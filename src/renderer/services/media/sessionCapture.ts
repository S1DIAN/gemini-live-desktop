import { AudioInputController } from "../audio/audioInputController";
import { ScreenCaptureController } from "./screenCaptureController";
import { CameraCaptureController } from "./cameraCaptureController";
import { useSessionStore } from "@renderer/state/sessionStore";

export const audioController = new AudioInputController();
export const screenController = new ScreenCaptureController();
export const cameraController = new CameraCaptureController();

// Capture outlives the Call route. End it on session failure even in Settings.
export async function stopCapture() {
  useSessionStore.getState().setStatus({
    micEnabled: false, micLevel: 0, screenEnabled: false, cameraEnabled: false
  });
  await Promise.allSettled([audioController.stop(), screenController.stop(), cameraController.stop()]);
}
