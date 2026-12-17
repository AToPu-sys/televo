import ExpoModulesCore
import SwiftUI
import Translation
import UIKit

public class TelevoTranslateModule: Module {
  private var window: UIWindow?

  public func definition() -> ModuleDefinition {
    Name("TelevoTranslate")

    Function("isAvailable") { () -> Bool in
      if #available(iOS 17.4, *) { return true }
      return false
    }

    AsyncFunction("translate") { (text: String) in
      guard #available(iOS 17.4, *), self.window == nil else { return }
      let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first
      else { return }
      // A window of its own. Presented over the message menu instead, the sheet
      // was torn down with the menu and left a layer that swallowed every touch.
      let previous = scene.windows.first(where: { $0.isKeyWindow })
      let window = UIWindow(windowScene: scene)
      window.windowLevel = .alert - 1
      window.backgroundColor = .clear
      let host = UIHostingController(rootView: AnyView(
        TranslateSheet(text: text) { [weak self, weak previous] in
          self?.window?.isHidden = true
          self?.window = nil
          previous?.makeKey()
        }))
      host.view.backgroundColor = .clear
      window.rootViewController = host
      self.window = window
      window.makeKeyAndVisible()
    }.runOnQueue(.main)
  }
}

/// An invisible screen whose only job is to hold the system translation sheet.
@available(iOS 17.4, *)
private struct TranslateSheet: View {
  let text: String
  let onClose: () -> Void
  @State private var shown = false

  var body: some View {
    // Tapping the empty screen always closes it, so it can never stay stuck.
    Color.black.opacity(0.001)
      .ignoresSafeArea()
      .onTapGesture { onClose() }
      .translationPresentation(isPresented: $shown, text: text)
      .task {
        // Let the message menu finish closing first.
        try? await Task.sleep(nanoseconds: 350_000_000)
        shown = true
      }
      .onChange(of: shown) { visible in
        if !visible { onClose() }
      }
  }
}
