import ExpoModulesCore
import SwiftUI
import Translation
import UIKit

public class TelevoTranslateModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TelevoTranslate")

    Function("isAvailable") { () -> Bool in
      if #available(iOS 17.4, *) { return true }
      return false
    }

    AsyncFunction("translate") { (text: String) in
      guard #available(iOS 17.4, *),
        let presenter = self.appContext?.utilities?.currentViewController()
      else { return }
      let host = UIHostingController(rootView: AnyView(EmptyView()))
      host.rootView = AnyView(
        TranslateSheet(text: text) { [weak host] in host?.dismiss(animated: false) })
      host.view.backgroundColor = .clear
      host.modalPresentationStyle = .overFullScreen
      presenter.present(host, animated: false)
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
    Color.clear
      .translationPresentation(isPresented: $shown, text: text)
      .onAppear { shown = true }
      .onChange(of: shown) { visible in
        if !visible { onClose() }
      }
  }
}
