import ExpoModulesCore
import UIKit

public class TouchPassthroughModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TouchPassthrough")

    // The call UI lives in react-native-screens' FullWindowOverlay: a plain
    // subview of the key window, above the app's root view, with no view
    // controller presentation (so nothing to animate away when a call ends,
    // and a text field underneath a minimized call keeps the keyboard).
    // A sheet presented AFTER the overlay was added (a profile opened while
    // a call is minimized) is inserted above it, though. Moving the overlay
    // back to the front whenever the call goes full screen keeps the call
    // on top of everything without presenting anything.
    AsyncFunction("bringCallOverlayToFront") {
      for scene in UIApplication.shared.connectedScenes {
        guard let windowScene = scene as? UIWindowScene else { continue }
        for window in windowScene.windows {
          for view in window.subviews where NSStringFromClass(type(of: view)).contains("FullWindowOverlayContainer") {
            window.bringSubviewToFront(view)
          }
        }
      }
    }.runOnQueue(.main)

    View(TouchPassthroughView.self) {
      Prop("passthroughEnabled") { (view: TouchPassthroughView, enabled: Bool?) in
        view.passthroughEnabled = enabled ?? false
      }
    }
  }
}
