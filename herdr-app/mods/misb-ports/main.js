import { View, div } from "gpui-kit";
import { Button, h_flex, Popover, v_flex } from "gpui-base";
import { checking, exec, home, layout, notify, run, setShared, shared, spaces, theme, window } from "herdr";

const PANEL = "misb-ports"; // Keep the existing layout ID so Files keeps its saved width.
const FILES = "workspace-files";
const activeSpace = () => spaces().find(s => s.active);
const activeMachine = () => activeSpace()?.machine ?? null;
const findPanel = node => node && (node.id === PANEL ? node : node.children?.map(findPanel).find(Boolean));

async function misbPorts(machine, ...args) {
  // Finder-launched Herdr may only have the system PATH, without hc, Node or sbx.
  const result = await exec("/bin/sh", ["-c", 'export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"; exec "$@"',
    "misb-ports", `${home()}/.local/bin/misb`, "ports", machine, ...args]);
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not read the Sandbox ports.");
  return JSON.parse(result.stdout);
}

export default class Ports extends View {
  init(_props, cx) {
    if (checking()) return;
    // sheet-tabs reads these buttons from an app-wide preference, not the layout.
    if (JSON.stringify(shared("workspace.panels")) !== "[]") setShared("workspace.panels", []);
    cx.timer.every(15000, cx => {
      if (window()?.visible && activeMachine() === this.machine) this.refresh(cx);
    });
  }

  refresh(cx) {
    const machine = this.machine;
    if (!machine || this.pending || checking()) return;
    const request = this.pending = {};
    cx.spawn(async cx => {
      try {
        // Show the button as soon as the Machine is identified, before listing its ports.
        if (!this.status?.available) {
          const available = await misbPorts(machine, "--probe");
          if (this.pending !== request) return;
          this.status = { available: available === true };
          if (!this.status.available) return;
          cx.notify();
        }
        const data = await misbPorts(machine);
        if (this.pending === request) this.status = { available: data !== null, data };
      } catch (error) {
        if (this.pending === request) this.status = { available: this.status?.available === true, error: error.message };
      } finally {
        if (this.pending === request) {
          this.pending = null;
          cx.notify();
        }
      }
    });
  }

  openPort(space, menu, id, { port, hostPort }, cx) {
    if (this.opening || menu !== this.menu || space.id !== activeSpace()?.id) return;
    this.opening = true;
    cx.spawn(async cx => {
      try {
        await misbPorts(space.machine, id, String(port), String(hostPort));
        if (this.menu === menu) this.menu = null;
      } catch (error) {
        notify({ title: "Could not open port", body: error.message, level: "error" });
        if (this.menu === menu) this.refresh(cx);
      } finally {
        this.opening = false;
        cx.notify();
      }
    });
  }

  toggles(space) {
    const panel = findPanel(layout());
    const key = space && `panel.${space.id}`;
    const showFiles = key != null && localStorage.getItem(key) === FILES;
    if (!checking() && panel && Boolean(panel.hidden) === showFiles) {
      run(showFiles ? "layout.show" : "layout.hide", { id: PANEL });
    }
    if (!space) return div();

    const t = theme();
    const count = this.status?.data?.mappings.length;
    const portsBg = this.menu ? t.selected : "#00000000";
    const portsFg = this.menu ? t.foreground : t.muted;
    const highlightHover = !this.menu && !this.suppressPortsHover;
    const hoverBg = highlightHover ? t.hover : portsBg;
    const hoverFg = highlightHover ? t.foreground : portsFg;
    const portsPointer = (value, cx) => {
      if (Boolean(this.portsPointer) === value) return;
      this.portsPointer = value;
      cx.notify();
    };
    const button = (id, text, label, on, act) => Button.new(id).h(28).px(9).rounded(7).text_size(12.5)
      .when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).focus(s => s.bg(t.selected)).accessibility_label(label).tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { if (space.id === activeSpace()?.id) act(cx); })
      .child(text);
    return h_flex().size_full().justify_end().items_end().pr(8)
      .child(h_flex().h(35).gap(3).items_center()
        .child(button("toggle-files", "Files", showFiles ? "Hide Files" : "Show Files", showFiles, cx => {
          localStorage.setItem(key, showFiles ? "closed" : FILES);
          cx.notify();
        }))
        .when(Boolean(this.status?.available), el => el.child(Popover.new("ports-dropdown").anchor("top_right")
          .open(Boolean(this.menu))
          .on_open_change((open, cx) => {
            if (!open) {
              this.menu = null;
              this.suppressPortsHover = this.portsPointer && this.portsHovered;
            } else if (space.id === activeSpace()?.id) {
              this.menu = { space: space.id };
              this.refresh(cx);
            }
            cx.notify();
          })
          .trigger(Button.new("show-ports").h(28).px(9).rounded(7).text_size(12.5)
            .bg(portsBg).text_color(portsFg)
            .hover(s => s.bg(hoverBg).text_color(hoverFg))
            .focus(s => s.bg(this.portsHovered ? hoverBg : portsBg)
              .text_color(!this.portsPointer ? t.foreground : this.portsHovered ? hoverFg : portsFg))
            .on_hover((hovered, cx) => {
              if (this.portsHovered === hovered) return;
              this.portsHovered = hovered;
              if (!hovered) this.suppressPortsHover = false;
              cx.notify();
            })
            .on_mouse_down("left", (_e, cx) => portsPointer(true, cx))
            .on_mouse_down_out((_e, cx) => { if (!this.menu) portsPointer(false, cx); })
            .on_key_down((_e, cx) => portsPointer(false, cx))
            .accessibility_label(count == null ? "Ports" : `Ports: ${count} published`)
            .child(h_flex().items_center().gap(5)
              .when(count != null, el => el.child(h_flex().h(16).min_w(16).px(4).rounded(8).bg(t.raised)
                .items_center().justify_center().text_color(t.foreground).text_size(10).child(String(count))))
              .child("Ports ▾")))
          .when(Boolean(this.menu), popover => popover.content(v_flex().pt(2).child(this.portMenu(space, this.menu, t)))))));
  }

  render(cx) {
    const space = activeSpace();
    const machine = space?.machine ?? null;
    if (machine !== this.machine) {
      this.machine = machine;
      this.status = this.pending = null;
      this.refresh(cx);
    }
    if (!this.status?.available || this.menu?.space !== space?.id) this.menu = null;
    return this.toggles(space);
  }

  portMenu(space, menu, t) {
    const { data, error } = this.status;
    const text = error || (data === undefined ? "Loading…" : data ? "No published ports. Run misb map in the Sandbox." : "No misb Sandbox selected.");
    return v_flex().w(280).p(10).gap(5).text_size(13).bg(t.popover).rounded(8).border_1().border_color(t.border).shadow_md()
      .child(div().flex_none().font_semibold().text_color(t.foreground).child("Ports"))
      .child(data?.mappings.length
        ? v_flex().min_h(0).max_h(165).overflow_y_scrollbar().mode("hover").gap(3)
          .children(data.mappings.map(mapping => {
            const { port, hostPort } = mapping;
            const url = `http://127.0.0.1:${hostPort}/`;
            return Button.new(`port-${port}-${hostPort}`).flex().w_full().h(32).flex_none().px(7).rounded(6)
              .hover(s => s.bg(t.hover)).focus(s => s.bg(t.selected))
              .accessibility_label(`Open ${url} for Sandbox port ${port}`).tooltip(url)
              .on_click((_e, cx) => this.openPort(space, menu, data.id, mapping, cx))
              .child(h_flex().size_full().items_center().justify_between().gap(8)
                .child(div().text_color(t.foreground).child(`:${port}`))
                .child(div().truncate().text_color(t.dim).child(url)));
          }))
        : div().text_color(error ? t.blocked : t.dim).child(text));
  }
}
