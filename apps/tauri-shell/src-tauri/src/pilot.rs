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

    if (MODE === "reply") {
      // Send into an EXISTING thread. The thread mode always lands on the new-session composer, so
      // this opens the first sidebar thread first and then writes into that thread's own composer.
      const rows = () =>
        [...document.querySelectorAll("[data-thread-item]")].map((e) =>
          (e.innerText || "").replace(/\s+/g, " ").slice(0, 60),
        );
      step("01-rows", "count=" + document.querySelectorAll("[data-thread-item]").length + "|" + rows().join(" || ").slice(0, 300));
      const row = document.querySelector("[data-thread-item]");
      if (!row) {
        step("02-open", "NO THREAD ROW");
        return;
      }
      const r = row.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + Math.min(80, r.width / 2), r.y + r.height / 2) ?? row;
      hit.click();
      await sleep(4000);
      const box = document.querySelector('[contenteditable="true"]');
      step("02-open", box ? "opened" : "NO COMPOSER body=" + text().slice(0, 160));
      if (!box) return;
      box.focus();
      box.click();
      await sleep(400);
      document.execCommand("insertText", false, __PROMPT__);
      await sleep(900);
      step("04-typed", (box.textContent || "").slice(0, 120));
      const submit = [...document.querySelectorAll("button, [role=button]")].find((b) =>
        /Submit message|发送/i.test((b.getAttribute("aria-label") || "") + " " + (b.textContent || "")),
      );
      if (!submit) {
        step("05-submitted", "MISSING");
        return;
      }
      submit.click();
      step("05-submitted", "clicked");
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
