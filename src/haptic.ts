/**
 * A light tap of the phone's vibration motor. iPhone Safari has no vibration API; toggling an
 * iOS 18+ switch control (<input type="checkbox" switch>) makes the system play its haptic,
 * so we flip a hidden one. Android Chrome has navigator.vibrate. Elsewhere: nothing happens.
 */
let label: HTMLLabelElement | null = null;

export function haptic() {
  if (navigator.vibrate?.(12)) return;
  if (!label) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.setAttribute("switch", "");
    input.id = "haptic-switch";
    label = document.createElement("label");
    label.htmlFor = input.id;
    label.setAttribute("aria-hidden", "true");
    label.style.cssText = "position:fixed;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;left:-10px;top:-10px";
    label.append(input);
    document.body.append(label);
  }
  label.click();
}
