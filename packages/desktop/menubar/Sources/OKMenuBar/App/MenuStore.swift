import Foundation
import OKMenuBarCore

final class MenuStore {
  var view: MenuView?
  var layout: MenuLayout?
  var facts = HostDownFacts(launchLimit: nil, owner: .none)
  var refusal: GatewayOwner?

  let productName: String

  init(productName: String) {
    self.productName = productName
  }

  func presentation() -> MenuPresentation {
    .of(layout: layout, facts: facts, product: productName)
  }
}
