// Drives the real UI inside the webview and reports every step to the shell's loopback port.
// This is UI automation, not an API bypass: it clicks the same buttons a person would.
// Placeholders: __PORT__ is replaced by the shell before injection.
const PILOT_SCRIPT: &str = r##"
(() => {
  if (window.__t3Pilot) return;
  window.__t3Pilot = true;
  const PORT = __PORT__;
  const step = (name, detail) => {
    const img = new Image();
    img.src =
      "http://127.0.0.1:" + PORT + "/boot?s=pilot&h=" + encodeURIComponent(name) +
      "&t=" + encodeURIComponent(String(detail || "").replace(/\s+/g, " ").slice(0, 300)) +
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
    PILOT_SCRIPT
        .replace("__PORT__", &port.to_string())
        .replace("__PROMPT__", &escaped)
}
