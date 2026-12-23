#include <Kepler/turbomodule/KeplerTurboModule.h>
#include <Kepler/turbomodule/KeplerTurboModuleRegistration.h>
#include <arpa/inet.h>
#include <sys/socket.h>
#include <unistd.h>
#include <string>

using namespace com::amazon::kepler::turbomodule;

namespace truongflix {

// The bundled chooser can request a single local broadcast. It cannot supply
// a destination, packet contents or port, and the web app has no socket API.
class TruongFlixDiscovery final : public KeplerTurboModule {
    int socket_ = -1;

public:
    TruongFlixDiscovery() : KeplerTurboModule("TruongFlixDiscovery") {}
    ~TruongFlixDiscovery() noexcept override { stop(); }

    void aggregateMethods(MethodAggregator<KeplerTurboModule>& methods) const noexcept override {
        methods.addMethod("start", &TruongFlixDiscovery::start);
        methods.addMethod("receive", &TruongFlixDiscovery::receive);
        methods.addMethod("stop", &TruongFlixDiscovery::stop);
    }

    void stop() {
        if (socket_ >= 0) close(socket_);
        socket_ = -1;
    }

    bool start() {
        stop();
        socket_ = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
        if (socket_ < 0) return false;
        const int enable = 1;
        sockaddr_in destination{};
        destination.sin_family = AF_INET;
        destination.sin_port = htons(8733);
        destination.sin_addr.s_addr = htonl(INADDR_BROADCAST);
        constexpr char query[] = "TruongFlix/1 discover";
        if (setsockopt(socket_, SOL_SOCKET, SO_BROADCAST, &enable, sizeof(enable)) < 0 ||
            sendto(socket_, query, sizeof(query) - 1, 0, reinterpret_cast<sockaddr*>(&destination),
                   sizeof(destination)) < 0) {
            stop();
            return false;
        }
        return true;
    }

    // Nonblocking reads keep the remote responsive even when broadcasts are blocked.
    std::string receive() {
        if (socket_ < 0) return {};
        sockaddr_in peer{};
        socklen_t size = sizeof(peer);
        char packet[1025];
        const auto count = recvfrom(socket_, packet, sizeof(packet), 0,
                                    reinterpret_cast<sockaddr*>(&peer), &size);
        if (count <= 0 || count > 1024 || peer.sin_family != AF_INET) return {};
        const auto ip = ntohl(peer.sin_addr.s_addr);
        if ((ip >> 24) != 10 && (ip >> 20) != 0xac1 && (ip >> 16) != 0xc0a8) return {};
        char address[INET_ADDRSTRLEN];
        if (!inet_ntop(AF_INET, &peer.sin_addr, address, sizeof(address))) return {};
        return std::string(address) + '\n' + std::string(packet, count);
    }
};

} // namespace truongflix

extern "C" __attribute__((visibility("default"))) void autoLinkKeplerTurboModulesV1() noexcept {
    KEPLER_REGISTER_TURBO_MODULE(truongflix, TruongFlixDiscovery);
}
