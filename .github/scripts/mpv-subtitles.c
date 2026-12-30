// Render a black clip with alternating one- and two-line captions offscreen.
// Reading mpv's text properties alone misses corrupt glyphs in the first frame.
#define GL_SILENCE_DEPRECATION
#include <OpenGL/OpenGL.h>
#include <OpenGL/gl3.h>
#include <dlfcn.h>
#include <mpv/client.h>
#include <mpv/render_gl.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

#define CHECK(ok) do { if (!(ok)) { fprintf(stderr, "Failed: %s\n", #ok); return 1; } } while (0)
enum { WIDTH = 960, HEIGHT = 540 };
static unsigned char pixels[WIDTH * HEIGHT][4];
static atomic_bool pending;

static void redraw(void *unused) { atomic_store(&pending, true); }
static void *resolve(void *unused, const char *name) { return dlsym(RTLD_DEFAULT, name); }

int main(int argc, char **argv) {
    CHECK(argc == 2);
    CGLPixelFormatAttribute attrs[] = {
        kCGLPFAOpenGLProfile, (CGLPixelFormatAttribute)kCGLOGLPVersion_3_2_Core, kCGLPFAAccelerated,
        kCGLPFAAllowOfflineRenderers, kCGLPFAColorSize, 24, kCGLPFAAlphaSize, 8, 0
    };
    CGLPixelFormatObj format = NULL;
    GLint count;
    if (CGLChoosePixelFormat(attrs, &format, &count) || !format) {
        puts("::notice::No accelerated OpenGL context. The software playback test runs separately.");
        return 0;
    }
    CGLContextObj gl;
    CHECK(CGLCreateContext(format, NULL, &gl) == kCGLNoError);
    CHECK(CGLSetCurrentContext(gl) == kCGLNoError);
    GLuint texture, fbo;
    glGenTextures(1, &texture);
    glBindTexture(GL_TEXTURE_2D, texture);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, WIDTH, HEIGHT, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texture, 0);
    CHECK(glCheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE);
    glClear(GL_COLOR_BUFFER_BIT);

    mpv_handle *player = mpv_create();
    CHECK(player);
    const char *options[][2] = {
        {"vo", "libmpv"}, {"config", "no"}, {"load-scripts", "no"}, {"osd-level", "0"},
        {"audio", "no"}, {"sid", "1"}, {"sub-auto", "no"}, {"sub-font", "Helvetica Neue"},
        {"blend-subtitles", "yes"}, {"sub-fix-timing", "yes"}, {"sub-font-size", "46"},
        {"sub-outline-size", "2.5"}, {"sub-shadow-offset", "1"}, {"sub-margin-y", "54"},
        {"untimed", "yes"}, {"framedrop", "no"}
    };
    for (size_t i = 0; i < sizeof(options) / sizeof(*options); ++i)
        CHECK(mpv_set_option_string(player, options[i][0], options[i][1]) >= 0);
    CHECK(mpv_initialize(player) >= 0);
    mpv_opengl_init_params init = {.get_proc_address = resolve};
    mpv_render_param params[] = {
        {MPV_RENDER_PARAM_API_TYPE, MPV_RENDER_API_TYPE_OPENGL},
        {MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &init}, {0}
    };
    mpv_render_context *renderer;
    CHECK(mpv_render_context_create(&renderer, player, params) == 0);
    mpv_render_context_set_update_callback(renderer, redraw, NULL);
    const char *load[] = {"loadfile", argv[1], NULL};
    CHECK(mpv_command(player, load) >= 0);
    mpv_opengl_fbo frame = {.fbo = fbo, .w = WIDTH, .h = HEIGHT};
    int flip = 1;
    mpv_render_param target[] = {
        {MPV_RENDER_PARAM_OPENGL_FBO, &frame}, {MPV_RENDER_PARAM_FLIP_Y, &flip}, {0}
    };
    time_t deadline = time(NULL) + 30;
    int ink[8] = {0}, frames[8] = {0}, group = 0;
    while (mpv_wait_event(player, 0)->event_id != MPV_EVENT_END_FILE) {
        CHECK(time(NULL) < deadline);
        if (!atomic_exchange(&pending, false)) { usleep(1000); continue; }
        if (!(mpv_render_context_update(renderer) & MPV_RENDER_UPDATE_FRAME)) continue;
        glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        glViewport(0, 0, WIDTH, HEIGHT);
        CHECK(mpv_render_context_render(renderer, target) >= 0);
        glBindFramebuffer(GL_READ_FRAMEBUFFER, fbo);
        glReadPixels(0, 0, WIDTH, HEIGHT, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
        int bright = 0;
        for (int i = 0; i < WIDTH * HEIGHT; ++i) bright += pixels[i][0] > 128;
        // Allow a handful of antialiased edge pixels to vary across GPUs.
        if (abs(bright - ink[group]) > 8) {
            CHECK(group < 7);
            ink[++group] = bright;
        }
        ++frames[group];
    }
    mpv_render_context_free(renderer);
    mpv_terminate_destroy(player);
    // Black, six full cues, black. A stale atlas creates an extra one-frame group.
    CHECK(group == 7 && ink[7] == 0 && ink[2] > ink[1]);
    for (int i = 1; i <= 6; ++i)
        CHECK(frames[i] >= 20 && ink[i] > 0 && abs(ink[i] - ink[i % 2 ? 1 : 2]) <= 8);
    puts("Six complete subtitle cues without a flash.");
    return 0;
}
