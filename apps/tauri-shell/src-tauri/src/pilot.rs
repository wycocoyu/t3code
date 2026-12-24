// Drives the real UI inside the webview and reports every step to the shell's loopback port.
// This is UI automation, not an API bypass: it clicks the same buttons a person would.
// Placeholders: __PORT__ is replaced by the shell before injection.
const PILOT_SCRIPT: &str = r##"
(() => {
  if (window.__t3Pilot) return;
  window.__t3Pilot = true;
  const PORT = __PORT__;
  const MODE = __MODE__;
  const step = (name, detail) => {
    const img = new Image();
    img.src =
      "http://127.0.0.1:" + PORT + "/boot?s=pilot&h=" + encodeURIComponent(name) +
      "&t=" + encodeURIComponent(String(detail || "").replace(/\s+/g, " ").slice(0, 1800)) +
      "&r=" + Math.random();
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const text = () => (document.body && document.body.innerText) || "";
  const findButton = (labels) => {
    const all = [...document.querySelectorAll("button, [role=button], a")];
    for (const label of labels) {
      const hit = all.find((el) => (el.textContent || "").trim().includes(label));
      if (hit) return hit;
    }
    return null;
  };
  const waitFor = async (labels, timeoutMs) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = findButton(labels);
      if (hit) return hit;
      await sleep(500);
    }
    return null;
  };

  const run = async () => {
    await sleep(2500);
    step("00-boot", text().slice(0, 120));

    if (MODE === "group") {
      // Native flow, driven through the real menus: ungroup one thread, then re-create its group
      // from the thread row's own menu so the whole create path is exercised, not just read.
      const rows = () => [...document.querySelectorAll("[data-thread-item]")];
      step("01-rows", "count=" + rows().length);
      const openMenu = async (el) => {
        const r = el.getBoundingClientRect();
        // The handler lives on an inner element of the row, and events do not propagate downward,
        // so the gesture must target whatever is actually painted at that point.
        const target =
          document.elementFromPoint(r.x + Math.min(60, r.width / 2), r.y + r.height / 2) ?? el;
        target.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 60, clientY: r.y + r.height / 2, button: 2 }),
        );
        await sleep(1500);
        return [...document.querySelectorAll('[role="menuitem"], [role="menu"] [aria-haspopup]')]
          .map((m) => (m.textContent || "").trim().slice(0, 24))
          .filter(Boolean);
      };
      const clickMenu = async (label) => {
        const hit = [...document.querySelectorAll('[role="menuitem"], [role="menu"] [aria-haspopup]')].find((m) =>
          (m.textContent || "").includes(label),
        );
        if (!hit) return false;
        hit.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        hit.click();
        await sleep(1500);
        return true;
      };
      let items = await openMenu(rows()[0]);
      step("02-row-menu", items.join(" | ").slice(0, 300));
      if (items.some((t) => t.includes("从分组中移除"))) {
        await clickMenu("从分组中移除");
        await sleep(2000);
        step("03-ungrouped", "groups=" + [...document.querySelectorAll('[data-sidebar-row^="group:"]')].length);
      }
      items = await openMenu(rows()[0]);
      step("04-menu-after", items.join(" | ").slice(0, 300));
      await clickMenu("添加到分组");
      await sleep(1200);
      items = [...document.querySelectorAll('[role="menuitem"], [role="menu"] [aria-haspopup]')].map((m) =>
        (m.textContent || "").trim().slice(0, 24),
      );
      step("05-submenu", items.join(" | ").slice(0, 300));
      await clickMenu("新建分组");
      await sleep(1800);
      const dlg = document.querySelector('[role="dialog"], [role="alertdialog"]');
      step("06-dialog", dlg ? (dlg.innerText || "").replace(/\s+/g, " ").slice(0, 260) : "NO DIALOG");
      const input = dlg && (dlg.querySelector('input[type="text"], input:not([type])') || dlg.querySelector("input"));
      if (input) {
        input.focus();
        document.execCommand("insertText", false, "1223 | 演示 | 手工分组");
        await sleep(800);
        step("07-typed", input.value.slice(0, 40));
      }
      const create = dlg && [...dlg.querySelectorAll("button")].find((b) => /创建分组|Edit group|Add to group/.test(b.textContent || ""));
      step("08-create-btn", create ? (create.textContent || "").trim().slice(0, 30) : "NOT FOUND");
      if (create) {
        create.click();
        await sleep(4000);
      }
      const groups = [...document.querySelectorAll('[data-sidebar-row^="group:"]')].map((e) =>
        (e.innerText || "").replace(/\s+/g, " ").slice(0, 60),
      );
      step("09-groups", groups.join(" || ") || "NONE");
      return;
    }

    if (MODE === "features") {
      const menuItems = () =>
        [...document.querySelectorAll('[role="menuitem"], [role="menu"] [aria-haspopup]')]
          .map((m) => (m.textContent || "").trim().slice(0, 22))
          .filter(Boolean);
      const row = document.querySelector("[data-thread-item]");
      if (!row) {
        step("01-row", "NO THREAD ROW");
        return;
      }
      const r = row.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + Math.min(80, r.width / 2), r.y + r.height / 2) ?? row;
      hit.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 80, clientY: r.y + r.height / 2, button: 2 }),
      );
      await sleep(1500);
      const items = menuItems();
      step("02-menu", items.join(" | ").slice(0, 500));
      step("03-has-group", String(items.some((t) => t.includes("分组"))));
      step("04-organize", String(items.some((t) => t.trim() === "整理")));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(600);

      location.hash = "#/settings/labs";
      await sleep(3500);
      const body = text();
      step("05-labs", body.slice(0, 900));
      const sw = [...document.querySelectorAll('[role="switch"], button[aria-checked]')].find((el) => {
        let node = el;
        for (let d = 0; d < 6 && node.parentElement; d++) {
          node = node.parentElement;
          const t = node.innerText || "";
          if (t.length > 12 && /标题|改名|Title/i.test(t)) return true;
        }
        return false;
      });
      step("06-live-switch", sw ? "found:" + sw.getAttribute("aria-checked") : "NOT FOUND");
      if (sw) {
        sw.click();
        await sleep(2500);
        step("07-after-toggle", String(sw.getAttribute("aria-checked")) + "|" + text().slice(0, 200));
      }
      return;
    }

    if (MODE === "providers") {
      // The enable control lives in the welcome wizard's "Add more agents" expander, not on the
      // providers settings page, which only lists providers that are already enabled.
      location.hash = "#/welcome";
      await sleep(4000);
      step("01-welcome", text().slice(0, 2000));
      const more = findButton(["添加更多智能体", "Add more agents"]);
      step("02-more-btn", more ? (more.textContent || "").trim().slice(0, 40) : "NOT FOUND");
      if (more) {
        more.click();
        await sleep(2500);
        step("03-expanded", text().slice(0, 2000));
      }
      const target = [...document.querySelectorAll("button, [role=button]")].find((b) =>
        /启用.*Pi|Turn on.*Pi/i.test((b.getAttribute("aria-label") || "") + " " + (b.textContent || "")),
      );
      step("04-target", target ? ((target.getAttribute("aria-label") || target.textContent) || "").trim().slice(0, 60) : "NONE");
      if (target) {
        target.click();
        await sleep(8000);
        step("05-pi-after", text().slice(0, 2000));
      }
      return;
    }

    if (MODE === "titles") {
      // Effective title settings, read out of the real settings UI: the rule lives in a collapsed
      // "Advanced" fold on the threads page, so the fold has to be opened the way a person would.
      location.hash = "#/settings/threads";
      const field = () =>
        [...document.querySelectorAll("textarea")].find((el) =>
          /title|标题/i.test(el.getAttribute("aria-label") || ""),
        );
      // The settings route mounts after boot, so a fixed sleep raced it and answered NO TEXTAREA on
      // a warm app. Poll the way a person waits for the page, then open the fold the row hides behind.
      let area = null;
      let folds = 0;
      for (let i = 0; i < 15; i++) {
        await sleep(2000);
        area = field();
        if (area) break;
        const found = [...document.querySelectorAll("button")].filter((b) =>
          /advanced|高级/i.test((b.textContent || "").trim()),
        );
        folds = found.length;
        if (i === 3) {
          for (const fold of found) fold.click();
        }
      }
      step(
        "01-folds",
        "folds=" + folds + "|found=" + Boolean(area) + "|page=" + text().slice(0, 120),
      );
      step("02-instructions", area ? "found:" + (area.value || "").slice(0, 400) : "NO TEXTAREA");
      const row = area ? area.closest("[data-slot=settings-row]") : null;
      const reset = row
        ? [...row.querySelectorAll("button")].some((b) =>
            /reset|重置/i.test((b.getAttribute("aria-label") || b.textContent || "")),
          )
        : false;
      step("03-nondefault", String(reset) + "|row=" + (row ? (row.innerText || "").replace(/\s+/g, " ").slice(0, 160) : "NO ROW"));
      // The prefix control lives on the Labs page (apps/web/src/components/settings/LabsSettingsPanel.tsx,
      // row "Thread title dates"), and the shell boots in Chinese, so match both locales.
      location.hash = "#/settings/labs";
      await sleep(3500);
      const rowLabel = /会话标题日期|Thread title dates/i;
      const triggers = () =>
        [...document.querySelectorAll('[role="combobox"], button[aria-haspopup="listbox"], select')];
      const seen = triggers()
        .map((el) => (el.getAttribute("aria-label") || "") + "=" + (el.textContent || "").trim().slice(0, 24))
        .filter((s) => /标题|title|日期|date/i.test(s))
        .slice(0, 6);
      const trig = triggers().find(
        (el) => rowLabel.test(el.getAttribute("aria-label") || "") || rowLabel.test(el.textContent || ""),
      );
      step("04-prefix", trig ? "found:" + (trig.textContent || "").trim().slice(0, 40) : "NO CONTROL seen=" + seen.join(","));
      const lrow = trig ? trig.closest("[data-slot=settings-row]") : null;
      const lreset = lrow
        ? [...lrow.querySelectorAll("button")].some((b) =>
            /重置|reset/i.test((b.getAttribute("aria-label") || b.textContent || "")),
          )
        : false;
      step("05-prefix-nondefault", String(lreset) + "|rows=" + seen.join(",").slice(0, 200));
      return;
    }

    if (MODE === "suggest") {
      // Grouping proposals, read and answered through the real sidebar. The switch is off by
      // default and the model row is rendered inside it, so this reads the row, turns it on, and
      // then waits for the background pass to leave a proposal on a thread.
      const rows = () => [...document.querySelectorAll("[data-thread-item]")];
      const rowText = (el) => (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60);
      let rowWait = 0;
      while (rowWait <= 30000 && rows().length < 2) {
        await sleep(1000);
        rowWait += 1000;
      }
      step(
        "01-rows",
        "count=" + rows().length + "|waited=" + rowWait + "|" +
          rows().slice(0, 3).map(rowText).join(" || ").slice(0, 300),
      );
      if (rows().length < 2) {
        step("01b-abort", "NEED TWO THREAD ROWS");
        return;
      }

      // Both settings controls carry their own accessible name, so the anchors do not depend on a
      // settings-row container's innerText, which the `titles` mode note records as unreliable.
      const byLabel = (re, selector) =>
        [...document.querySelectorAll(selector)].find((el) =>
          re.test(el.getAttribute("aria-label") || ""),
        );
      // The shell boots in Chinese, so match both locales for every label below.
      const groupLabel = /会话分组建议|Thread grouping suggestions/i;
      const modelLabel = /分组建议模型|Grouping suggestion model/i;
      location.hash = "#/settings/labs";
      let sw = null;
      for (let i = 0; i < 15; i++) {
        await sleep(2000);
        sw = byLabel(groupLabel, '[role="switch"], button[aria-checked]');
        if (sw) break;
      }
      step("02-switch", sw ? "found checked=" + String(sw.getAttribute("aria-checked")) : "NO CONTROL");
      if (!sw) {
        // Route and control counts, which say whether the Labs page mounted at all, rather than the
        // body prefix, which is the sidebar on every route including this one.
        step(
          "02b-labs",
          "route=" + location.hash +
            "|settingRows=" + document.querySelectorAll("[data-slot=settings-row]").length +
            "|switches=" + document.querySelectorAll('[role="switch"]').length +
            "|titles=" +
            [...document.querySelectorAll("[data-slot=settings-row] h3")]
              .map((el) => (el.textContent || "").trim().slice(0, 20))
              .filter(Boolean)
              .slice(0, 10)
              .join(","),
        );
        return;
      }
      if (sw.getAttribute("aria-checked") !== "true") {
        sw.click();
        await sleep(2500);
        step("02c-turned-on", "checked=" + String(sw.getAttribute("aria-checked")));
      }

      // The model row only exists while the switch is on, and it lives on this Labs page rather
      // than the threads page: the row it follows is a Labs row.
      const trigger = byLabel(modelLabel, '[data-slot="select-trigger"], [role="combobox"]');
      step(
        "03-model",
        trigger
          ? "found:" + (trigger.textContent || "").trim().slice(0, 60)
          : "NO CONTROL seen=" +
            [...document.querySelectorAll('[data-slot="select-trigger"], [role="combobox"]')]
              .map((el) => (el.getAttribute("aria-label") || "").slice(0, 24))
              .filter(Boolean)
              .join(",")
              .slice(0, 200),
      );

      location.hash = "#/";
      const note = () => document.querySelector("[data-group-suggestion]");
      const begin = Date.now();
      let found = null;
      while (Date.now() - begin < 180000) {
        found = note();
        if (found) break;
        await sleep(3000);
      }
      // Report the parts separately: a one-line row's own text shows only the counts, because the
      // group name lives in the button and its reason is tooltip-only there. `reason=tooltip-only`
      // is therefore the compact variant, not a missing translation.
      const labelOf = (el) => (el ? (el.textContent || "").replace(/\s+/g, " ").trim() : "");
      const reasonEl = found ? found.querySelector("span[dir]") : null;
      const nameOf = labelOf(found && found.querySelector("button"));
      const counts = found
        ? [...found.querySelectorAll("span")]
            .filter((el) => el !== reasonEl)
            .map(labelOf)
            .filter(Boolean)
            .slice(0, 4)
            .join(",")
        : "";
      step(
        "04-proposal",
        found
          ? "found name=" + nameOf.slice(0, 60) +
            "|counts=" + counts.slice(0, 60) +
            "|reason=" + (reasonEl ? labelOf(reasonEl).slice(0, 140) : "tooltip-only")
          : "NONE",
      );
      if (!found) return;

      const host = found.closest("[data-thread-item]") ?? rows()[0];
      const r = host.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + Math.min(60, r.width / 2), r.y + r.height / 2) ?? host;
      hit.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 60, clientY: r.y + r.height / 2, button: 2 }),
      );
      await sleep(1500);
      const menuItems = () =>
        [...document.querySelectorAll('[role="menuitem"], [role="menu"] [aria-haspopup]')]
          .map((m) => (m.textContent || "").trim().slice(0, 28))
          .filter(Boolean);
      step("05-menu", menuItems().join(" | ").slice(0, 400));

      // Base UI will not open its menu from a synthetic contextmenu, so `05-menu` is only a report.
      // Accepting uses the affordance's own button, which is also the shorter path a user takes.
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(600);
      const accept = found.querySelector("button");
      step(
        "06-accepted",
        accept
          ? "clicking:" + labelOf(accept).slice(0, 48) + (accept.disabled ? "(disabled)" : "")
          : "NO BUTTON|name=" + nameOf.slice(0, 40),
      );
      if (!accept || accept.disabled) return;
      accept.click();
      // Poll for the result rather than sampling once: the shell repaints the list when the group
      // lands, and member rows carry `data-sidebar-parent="group:…"` even where no heading shows.
      const groupedCount = () =>
        document.querySelectorAll('[data-sidebar-parent^="group:"]').length;
      const headingCount = () => document.querySelectorAll('[data-sidebar-row^="group:"]').length;
      let settleMs = 0;
      while (settleMs < 15000 && (groupedCount() === 0 || note() !== null)) {
        await sleep(1000);
        settleMs += 1000;
      }
      step(
        "06b-after",
        "groupedRows=" + groupedCount() +
          "|headings=" + headingCount() +
          "|proposal=" + (note() ? "STILL THERE" : "gone") +
          "|waited=" + settleMs +
          "|rows=" + rows().length,
      );
      return;
    }

    if (MODE === "reply") {
      // Send into an EXISTING thread. The thread mode always lands on the new-session composer, so
      // this opens the first sidebar thread first and then writes into that thread's own composer.
      const rows = () =>
        [...document.querySelectorAll("[data-thread-item]")].map((e) =>
          (e.innerText || "").replace(/\s+/g, " ").slice(0, 60),
        );
      // A cold webview paints the sidebar only once the session is connected, so the fixed 2500ms
      // boot pause counted zero rows and the pilot gave up. Poll the way a person waits for the list.
      let row = null;
      let rowWait = 0;
      while (rowWait <= 30000) {
        row = document.querySelector("[data-thread-item]");
        if (row) break;
        await sleep(1000);
        rowWait += 1000;
      }
      step(
        "01-rows",
        "count=" + document.querySelectorAll("[data-thread-item]").length +
          "|waited=" + rowWait + "|" + rows().join(" || ").slice(0, 300),
      );
      if (!row) {
        step("02-open", "NO THREAD ROW");
        return;
      }
      const r = row.getBoundingClientRect();
      const clicked = (row.innerText || "").replace(/\s+/g, " ").slice(0, 60);
      const routeBefore = location.hash;
      const hit = document.elementFromPoint(r.x + Math.min(80, r.width / 2), r.y + r.height / 2) ?? row;
      hit.click();
      // The node that is on screen at click time is the one the old code typed into; keep it so the
      // report can say whether the panel swap replaced it (isConnected false) or only re-used it.
      const atClick = document.querySelector('[contenteditable="true"]');
      const editable = () => [...document.querySelectorAll('[contenteditable="true"]')];
      const describe = (el, i) =>
        i + ":" + (el.getAttribute("data-testid") || el.tagName.toLowerCase()) +
        (el.isConnected ? "" : " DETACHED") +
        (el.closest('[data-slot="composer-shell"]') ? " in-shell" : " no-shell") +
        (el.closest("main") ? " in-main" : " out-main") +
        " rect=" + Math.round(el.getBoundingClientRect().y) + "," + Math.round(el.getBoundingClientRect().height) +
        " html=" + el.outerHTML.replace(/\s+/g, " ").slice(0, 120);
      const findSubmit = (scope) => {
        // The send button relabels itself (queue / steer / resume) and its zh translation differs,
        // so match its own labels first and fall back to the form's submit button.
        const labels = /Submit message|发送消息|Queue message|加入队列|Steer message|引导当前执行|Resume thread|继续会话/i;
        const buttons = [...(scope || document).querySelectorAll("button")];
        return (
          buttons.find((b) =>
            labels.test((b.getAttribute("aria-label") || "") + " " + (b.textContent || "")),
          ) ||
          buttons.find((b) => b.type === "submit") ||
          null
        );
      };
      // Opening a thread replaces the panel, so a composer captured before the swap can already be
      // gone: execCommand then writes into a detached node and textContent stays empty. Prefer the
      // editable that sits in the same composer-shell as the submit button, which is the thread that
      // is actually open, rather than the first match in document order (a linked-thread pane or a
      // leftover draft composer is editable too).
      const pick = () => {
        const submit = findSubmit(document);
        const shell = submit ? submit.closest('[data-slot="composer-shell"]') : null;
        const live = editable().filter((el) => el.isConnected);
        const inShell = shell ? live.find((el) => el.closest('[data-slot="composer-shell"]') === shell) : null;
        return (
          inShell ||
          live.find((el) => el.getAttribute("data-testid") === "composer-editor") ||
          live[0] ||
          null
        );
      };
      let box = null;
      let waited = 0;
      while (waited < 15000) {
        await sleep(500);
        waited += 500;
        box = pick();
        // Boot lands on a draft composer, so an editable is present before the click has navigated.
        // Typing there would create a new thread instead of replying, so wait for the thread route.
        if (box && !location.hash.startsWith("#/draft/")) break;
        box = null;
      }
      if (!box) {
        step(
          "02-open",
          "NO COMPOSER waited=" + waited + "|count=" + editable().length +
            "|route=" + location.hash + "|clicked=" + clicked,
        );
        editable().forEach((el, i) => step("02b-candidate", describe(el, i)));
        step("02c-body", text().slice(0, 400));
        return;
      }
      step(
        "02-open",
        "opened waited=" + waited + "|count=" + editable().length +
          "|atClickStale=" + (atClick ? String(!atClick.isConnected) : "none") +
          "|pickedIsAtClick=" + String(atClick === box) +
          "|route=" + routeBefore + "->" + location.hash + "|clicked=" + clicked,
      );
      editable().forEach((el, i) => step("02b-candidate", describe(el, i)));
      const value = __PROMPT__;
      const typed = () => (box.textContent || "").trim();
      box.focus();
      box.click();
      await sleep(400);
      document.execCommand("insertText", false, value);
      await sleep(900);
      // Without a live caret inside the editor execCommand has no target, so drive the input event
      // sequence the editor listens to after placing the selection at the end of the editable.
      let path = "execCommand";
      if (!typed()) {
        box.focus();
        const selection = window.getSelection();
        if (selection) {
          selection.removeAllRanges();
          const range = document.createRange();
          range.selectNodeContents(box);
          range.collapse(false);
          selection.addRange(range);
        }
        box.dispatchEvent(
          new InputEvent("beforeinput", { inputType: "insertText", data: value, bubbles: true, cancelable: true }),
        );
        box.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: value, bubbles: true }));
        await sleep(900);
        path = typed() ? "input-events" : "empty";
      }
      step("03-path", path + "|len=" + typed().length);
      step("04-typed", typed().slice(0, 120));
      const shell = box.closest('[data-slot="composer-shell"]') || document;
      const submit = findSubmit(shell) || findSubmit(document);
      const dumpButtons = () =>
        [...shell.querySelectorAll("button")]
          .map((b) =>
            ((b.getAttribute("aria-label") || b.textContent || "?").trim().slice(0, 22)) +
            (b.disabled ? "(disabled)" : "") +
            (b.type === "submit" ? "(submit)" : ""),
          )
          .join(",")
          .slice(0, 400);
      if (!submit) {
        step("05-submitted", "MISSING buttons=" + dumpButtons());
        return;
      }
      if (!typed()) {
        step("05-submitted", "SKIPPED-EMPTY");
        return;
      }
      if (submit.disabled) {
        step(
          "05-submitted",
          "DISABLED:" + (submit.getAttribute("aria-label") || submit.textContent || "").trim().slice(0, 30) +
            "|buttons=" + dumpButtons(),
        );
        return;
      }
      submit.click();
      step(
        "05-submitted",
        "clicked:" + (submit.getAttribute("aria-label") || submit.textContent || "").trim().slice(0, 20) +
          "|path=" + path + "|text=" + typed().slice(0, 40),
      );
      // Watch that thread's row for a rename, so a stable title and a drifted one both show up.
      const begin = Date.now();
      let seen = "";
      while (Date.now() - begin < 150000) {
        await sleep(6000);
        const mark = (rows()[0] || "NO ROW") + "#" + (/已搞定|工作了/.test(text()) ? "done" : "running");
        if (mark !== seen) {
          seen = mark;
          step("06-watch", mark);
        }
      }
      step("07-final", rows().join(" || ").slice(0, 300));
      return;
    }

    // Welcome page: enable Pi, then enter the app.
    if (/You're set|agent ready|已就绪|智能体/.test(text()) && findButton(["添加更多智能体", "Add more agents"])) {
      findButton(["添加更多智能体", "Add more agents"]).click();
      await sleep(1500);
      const pi = findButton(["启用：Pi", "Turn on: Pi"]);
      step("01-pi-toggle", pi ? "found" : "missing; body=" + text().slice(0, 200));
      if (pi) {
        pi.click();
        await sleep(4000);
        step("02-pi-after-toggle", text().slice(0, 200));
      }
    }

    const start = findButton(["开始", "Start"]);
    if (start) {
      start.click();
      await sleep(3000);
      step("03-entered", text().slice(0, 160));
    }

    // Start without a project keeps the test in a scratch workspace.
    const noProject = findButton(["不关联项目开始", "Start without a project"]);
    if (noProject) {
      noProject.click();
      await sleep(3000);
      step("04-no-project", text().slice(0, 160));
    }

    // Composer: ask the agent to launch a child thread so the group tree forms.
    const box = document.querySelector('[contenteditable="true"]');
    if (!box) {
      step("05-composer", "MISSING; body=" + text().slice(0, 200));
      return;
    }
    box.focus();
    box.click();
    await sleep(400);
    const prompt =
      __PROMPT__;
    document.execCommand("insertText", false, prompt);
    await sleep(800);
    step("06-typed", (box.textContent || "").slice(0, 120));

    const labelled = (re) =>
      [...document.querySelectorAll("button, [role=button]")].find((b) =>
        re.test((b.getAttribute("aria-label") || "") + " " + (b.textContent || "")),
      );
    const submit = labelled(/Submit message|发送/i);
    if (!submit) {
      const near = [...document.querySelectorAll("button, [role=button]")]
        .map((b) => (b.getAttribute("aria-label") || b.textContent || "?").trim().slice(0, 22))
        .filter(Boolean)
        .slice(0, 40)
        .join(",");
      step("07-submit", "MISSING all=[" + near + "]");
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
      await sleep(2500);
      step("07b-enter", text().slice(0, 160));
    } else {
      submit.click();
      step("07-submitted", (submit.getAttribute("aria-label") || submit.textContent || "").trim().slice(0, 30));
    }

    // Watch for the reply and the group heading for up to 3 minutes.
    const begin = Date.now();
    let seen = "";
    while (Date.now() - begin < 180000) {
      await sleep(4000);
      const body = text();
      const groups = [...document.querySelectorAll('[data-sidebar-row^="group:"]')].map((e) =>
        (e.innerText || "").replace(/\s+/g, " ").slice(0, 60),
      );
      const reply = body.includes("壳内验收") && !body.includes("先调用 t3_thread_update");
      const mark = groups.join("|") + "#" + (reply ? "replied" : "waiting");
      if (mark !== seen) {
        seen = mark;
        step("08-watch", mark);
      }
      if (groups.length > 0 && reply) break;
    }
    step("09-final", text().slice(0, 300));
  };

  run().catch((e) => step("99-error", String((e && e.message) || e)));
})();
"##;

pub fn script(port: u16, enabled: bool) -> String {
    if !enabled {
        return String::new();
    }
    let prompt = std::env::var("T3_SHELL_PILOT_PROMPT")
        .unwrap_or_else(|_| "回复一个字：好。不要调用任何工具。".to_string());
    let escaped = serde_json::to_string(&prompt).unwrap_or_else(|_| "\"hi\"".to_string());
    let mode = std::env::var("T3_SHELL_PILOT_MODE").unwrap_or_else(|_| "thread".to_string());
    let mode_lit = serde_json::to_string(&mode).unwrap_or_else(|_| "\"thread\"".to_string());
    PILOT_SCRIPT
        .replace("__PORT__", &port.to_string())
        .replace("__MODE__", &mode_lit)
        .replace("__PROMPT__", &escaped)
}
