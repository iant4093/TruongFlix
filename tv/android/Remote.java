package app.truongflix.tv;

import android.os.Handler;
import android.os.Looper;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;

/** The TV browser and the desktop use the same actions and focus geometry. */
final class Remote {
    interface Listener {
        void press(String action, boolean release, boolean repeat, boolean controller);
    }

    private final Listener listener;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private String direction;
    private boolean leftTrigger, rightTrigger;

    Remote(Listener target) {
        listener = target;
    }

    private static String action(int key) {
        switch (key) {
            case KeyEvent.KEYCODE_DPAD_UP:
                return "up";
            case KeyEvent.KEYCODE_DPAD_DOWN:
                return "down";
            case KeyEvent.KEYCODE_DPAD_LEFT:
                return "left";
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                return "right";
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_BUTTON_A:
                return "accept";
            case KeyEvent.KEYCODE_BACK:
            case KeyEvent.KEYCODE_ESCAPE:
            case KeyEvent.KEYCODE_BUTTON_B:
            case KeyEvent.KEYCODE_BUTTON_SELECT:
                return "back";
            case KeyEvent.KEYCODE_BUTTON_X:
                return "secondary";
            case KeyEvent.KEYCODE_BUTTON_Y:
            case KeyEvent.KEYCODE_SEARCH:
                return "search";
            case KeyEvent.KEYCODE_BUTTON_L1:
            case KeyEvent.KEYCODE_PAGE_UP:
            case KeyEvent.KEYCODE_CHANNEL_UP:
                return "prevTab";
            case KeyEvent.KEYCODE_BUTTON_R1:
            case KeyEvent.KEYCODE_PAGE_DOWN:
            case KeyEvent.KEYCODE_CHANNEL_DOWN:
                return "nextTab";
            case KeyEvent.KEYCODE_BUTTON_L2:
            case KeyEvent.KEYCODE_MEDIA_REWIND:
                return "seekBack";
            case KeyEvent.KEYCODE_BUTTON_R2:
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
                return "seekForward";
            case KeyEvent.KEYCODE_MEDIA_PLAY:
                return "play";
            case KeyEvent.KEYCODE_MEDIA_PAUSE:
                return "pause";
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case KeyEvent.KEYCODE_BUTTON_START:
                return "start";
            case KeyEvent.KEYCODE_MEDIA_NEXT:
                return "next";
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                return "previous";
            case KeyEvent.KEYCODE_MEDIA_STOP:
                return "stop";
            default:
                return null;
        }
    }

    boolean key(KeyEvent event) {
        String action = action(event.getKeyCode());
        if (action == null || event.getAction() == KeyEvent.ACTION_MULTIPLE) return false;
        boolean release = event.getAction() == KeyEvent.ACTION_UP;
        if (!release || action.equals("accept")) {
            listener.press(
                    action,
                    release,
                    event.getRepeatCount() > 0,
                    event.isFromSource(InputDevice.SOURCE_GAMEPAD)
                            || KeyEvent.isGamepadButton(event.getKeyCode()));
        }
        return true;
    }

    private final Runnable repeat =
            new Runnable() {
                public void run() {
                    if (direction != null) {
                        listener.press(direction, false, true, true);
                        handler.postDelayed(this, 115);
                    }
                }
            };

    boolean motion(MotionEvent event) {
        if (!event.isFromSource(InputDevice.SOURCE_JOYSTICK)
                || event.getAction() != MotionEvent.ACTION_MOVE) return false;
        float x = event.getAxisValue(MotionEvent.AXIS_HAT_X);
        float y = event.getAxisValue(MotionEvent.AXIS_HAT_Y);
        if (x == 0 && y == 0) {
            x = event.getAxisValue(MotionEvent.AXIS_X);
            y = event.getAxisValue(MotionEvent.AXIS_Y);
        }
        String next = null;
        if (Math.max(Math.abs(x), Math.abs(y)) >= (direction == null ? .6f : .42f)) {
            next = Math.abs(x) > Math.abs(y) ? (x < 0 ? "left" : "right") : (y < 0 ? "up" : "down");
        }
        if (!java.util.Objects.equals(direction, next)) {
            handler.removeCallbacks(repeat);
            direction = next;
            if (next != null) {
                listener.press(next, false, false, true);
                handler.postDelayed(repeat, 365);
            }
        }
        boolean left =
                Math.max(
                                event.getAxisValue(MotionEvent.AXIS_LTRIGGER),
                                event.getAxisValue(MotionEvent.AXIS_BRAKE))
                        > .55f;
        boolean right =
                Math.max(
                                event.getAxisValue(MotionEvent.AXIS_RTRIGGER),
                                event.getAxisValue(MotionEvent.AXIS_GAS))
                        > .55f;
        if (left && !leftTrigger) listener.press("seekBack", false, false, true);
        if (right && !rightTrigger) listener.press("seekForward", false, false, true);
        leftTrigger = left;
        rightTrigger = right;
        return true;
    }

    void reset() {
        direction = null;
        handler.removeCallbacks(repeat);
        leftTrigger = rightTrigger = false;
    }
}
