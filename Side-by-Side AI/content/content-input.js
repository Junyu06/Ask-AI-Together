"use strict";

/** 折叠所有空白后比较：编辑器回填 <p>/<br> 结构时，逐字比对必然失败。 */
function compactText(text) {
  return String(text || "").replace(/\s+/g, "").trim();
}

/**
 * 发送链路的现场取证：写进 chrome.storage.local 的环状数组，
 * 出问题时不依赖 DevTools 也能复盘每一步。
 */
function oaDebug(entry) {
  try {
    if (typeof chrome === "undefined" || !chrome.storage?.local) return;
    chrome.storage.local.get("oa_send_debug", (cur) => {
      const list = Array.isArray(cur && cur.oa_send_debug) ? cur.oa_send_debug : [];
      list.push({ t: Date.now(), href: String(location.href).slice(0, 80), ...entry });
      while (list.length > 60) list.shift();
      chrome.storage.local.set({ oa_send_debug: list });
    });
  } catch (_error) {
    /* ignore */
  }
}

/** 先派发一套指针事件再 focus：部分框架只认“用户点进来”的焦点。 */
function tapFocus(el) {
  try {
    const rect = el.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + Math.min(rect.width / 2, 20),
      clientY: rect.top + Math.min(rect.height / 2, 10)
    };
    ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach((type) => {
      try {
        const Evt = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Evt(type, init));
      } catch (_error) {
        /* ignore */
      }
    });
  } catch (_error) {
    /* ignore */
  }
  try {
    el.focus();
  } catch (_error) {
    /* ignore */
  }
}

function setNativeInputValue(el, text) {
  const tag = String(el.tagName || "").toUpperCase();
  const proto = tag === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (nativeSetter) {
    nativeSetter.call(el, text);
  } else {
    el.value = text;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return compactText(el.value) === compactText(text);
}

function normalizeEditableText(text) {
  return String(text || "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replace(/\u00a0/g, " ");
}

function readEditableText(el) {
  return normalizeEditableText(el?.innerText || el?.textContent || "");
}

function readInputValue(el) {
  if (!el) return "";
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "INPUT") {
    return normalizeEditableText(el.value || "");
  }
  if (el.isContentEditable) {
    return readEditableText(el);
  }
  return normalizeEditableText(el.textContent || "");
}

function editableMatches(el, expected) {
  const want = compactText(normalizeEditableText(expected));
  if (!want) return false;
  const actual = compactText(readInputValue(el));
  if (actual === want) return true;
  // 富文本编辑器可能把内容拆进多个块，允许前缀一致即视为写入成功。
  if (want.length >= 16) return actual.startsWith(want.slice(0, 16));
  return false;
}

function placeCaretAtEnd(el) {
  const selection = window.getSelection?.();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function selectAllContents(el) {
  const selection = window.getSelection?.();
  if (!selection) return false;
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  } catch (_error) {
    return false;
  }
}

function replaceEditableContents(el, text) {
  const lines = normalizeEditableText(text).split("\n");
  const fragment = document.createDocumentFragment();

  lines.forEach((line, index) => {
    if (line) {
      fragment.appendChild(document.createTextNode(line));
    }
    if (index < lines.length - 1) {
      fragment.appendChild(document.createElement("br"));
    }
  });

  el.replaceChildren(fragment);
  placeCaretAtEnd(el);
}

function focusEditable(el) {
  try {
    if (!document.hasFocus()) window.focus();
  } catch (_error) {
    // ignore
  }
  el.focus();
  return true;
}

/**
 * 方案一：派发 paste 事件。
 * ProseMirror 系编辑器（ChatGPT / Gemini / Kimi）走原生粘贴通道，
 * 会把内容解析进自己的 state，比直接改 DOM 稳得多。
 */
function pasteTextIntoEditable(el, text) {
  let data = null;
  try {
    data = new DataTransfer();
    data.setData("text/plain", text);
  } catch (_error) {
    return false;
  }

  let event = null;
  try {
    event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
  } catch (_error) {
    event = null;
  }
  if (!event) {
    try {
      event = new Event("paste", { bubbles: true, cancelable: true });
    } catch (_error) {
      return false;
    }
  }
  if (!event.clipboardData) {
    try {
      Object.defineProperty(event, "clipboardData", { value: data });
    } catch (_error) {
      return false;
    }
  }

  try {
    el.dispatchEvent(event);
    return true;
  } catch (_error) {
    return false;
  }
}

/** 方案二：execCommand('insertText')，依赖编辑器和宿主 frame 都在焦点内。 */
function execCommandInsertText(el, text) {
  selectAllContents(el);
  try {
    return Boolean(document.execCommand("insertText", false, text));
  } catch (_error) {
    return false;
  }
}

function dispatchFallbackInputEvents(el) {
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/**
 * 带 inputType / data 的 InputEvent：ProseMirror 与 React 的受控输入
 * 都靠它把“外部写入”认成一次真实的文本输入。
 */
function dispatchTextInputEvents(el, text) {
  let ok = false;
  try {
    el.dispatchEvent(
      new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text })
    );
    ok = true;
  } catch (_error) {
    /* ignore */
  }
  try {
    el.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", data: text, composed: true })
    );
    ok = true;
  } catch (_error) {
    try {
      dispatchFallbackInputEvents(el);
    } catch (_error2) {
      /* ignore */
    }
  }
  return ok;
}

/**
 * 写入编辑器：按 粘贴 → execCommand → DOM 覆盖 的顺序尝试，
 * 每一步都要回读校验，校验不过才降级，避免一上来就破坏编辑器状态。
 * 每次尝试的结果都写进 oa_send_debug，便于事后定位。
 */
async function setContentEditableValue(el, text, _siteId = "") {
  tapFocus(el);
  const want = compactText(text);
  const trace = [];

  const attempts = [
    ["paste", () => {
      selectAllContents(el);
      return pasteTextIntoEditable(el, text);
    }],
    ["execCommand", () => execCommandInsertText(el, text)],
    ["dom+InputEvent", () => {
      replaceEditableContents(el, text);
      return dispatchTextInputEvents(el, text);
    }]
  ];

  for (const [name, attempt] of attempts) {
    let dispatched = false;
    try {
      dispatched = attempt() !== false;
    } catch (_error) {
      dispatched = false;
    }
    // 编辑器（ProseMirror）异步处理输入，留一点时间再回读。
    await sleep(dispatched ? 80 : 0);
    const actual = compactText(readInputValue(el));
    const matched = dispatched && Boolean(want) && actual === want;
    trace.push({ a: name, sent: dispatched, got: actual.length, want: want.length, ok: matched });
    if (matched) {
      globalThis.__oaLastInject = { attempt: name, trace };
      oaDebug({ stage: "inject", done: name, trace });
      return true;
    }
  }

  globalThis.__oaLastInject = { attempt: "none", trace };
  oaDebug({ stage: "inject", done: "none", trace });
  return Boolean(want) && compactText(readInputValue(el)) === want;
}

async function setInputValue(el, text, siteId = "") {
  if (!el) return false;

  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "INPUT") {
    focusEditable(el);
    return setNativeInputValue(el, text);
  }

  if (el.isContentEditable) {
    return setContentEditableValue(el, text, siteId);
  }

  return false;
}

function dispatchEnterKey(el) {
  const init = {
    bubbles: true,
    cancelable: true,
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    isComposing: false
  };
  ["keydown", "keypress", "keyup"].forEach((eventType) => {
    try {
      el.dispatchEvent(new KeyboardEvent(eventType, init));
    } catch (_error) {
      // ignore
    }
  });
}

/** 探查发送控件现状，用于定位“文本进去了但按钮一直灰”这类状态不同步。 */
function probeSendControls(site) {
  try {
    const all = queryDeepAll(site.sendSelectors || []);
    const visible = all.filter(isVisible);
    const enabled = visible.filter(isEnabled);
    return {
      total: all.length,
      visible: visible.length,
      enabled: enabled.length,
      labels: visible.slice(0, 4).map((el) => `${el.tagName.toLowerCase()}:${el.disabled ? "off" : "on"}`)
    };
  } catch (_error) {
    return { error: String(_error && _error.message) };
  }
}

/**
 * 提交：等发送按钮真正可用再点；等不到再试 requestSubmit / 合成 Enter。
 * 返回结构里带 via，上层据此上报真实结果，不再一律上报成功。
 */
async function submitSend(site, inputEl, options = {}) {
  const buttonTimeout = Number(options.buttonTimeout) > 0 ? Number(options.buttonTimeout) : 2500;
  const before = probeSendControls(site);
  const button = await waitFor(
    () => queryDeepFirstVisibleEnabled(site.sendSelectors || []),
    { timeout: buttonTimeout, interval: 80 }
  );

  if (button) {
    button.click();
    oaDebug({ stage: "submit", via: "button", probe: before });
    return { submitted: true, via: "button" };
  }

  const form = inputEl && inputEl.closest ? inputEl.closest("form") : null;
  if (form && typeof form.requestSubmit === "function") {
    try {
      form.requestSubmit();
      oaDebug({ stage: "submit", via: "requestSubmit", probe: before });
      return { submitted: true, via: "requestSubmit" };
    } catch (_error) {
      /* ignore */
    }
  }

  if (!inputEl) {
    oaDebug({ stage: "submit", via: "none", probe: before, reason: "send-control-not-found" });
    return { submitted: false, via: "none", reason: "send-control-not-found" };
  }

  tapFocus(inputEl);
  dispatchEnterKey(inputEl);
  oaDebug({ stage: "submit", via: "enter", probe: before, after: probeSendControls(site) });
  return { submitted: true, via: "enter" };
}

function clickSend(site, inputEl) {
  const button = queryDeepFirstVisibleEnabled(site.sendSelectors || []);
  if (button) {
    button.click();
    return true;
  }
  if (!inputEl) return false;
  focusEditable(inputEl);
  dispatchEnterKey(inputEl);
  return true;
}

async function clickSendWithRetry(site, inputEl, options = {}) {
  const attempts = Number(options.attempts) > 0 ? Number(options.attempts) : 1;
  const delayMs = Number(options.delay) >= 0 ? Number(options.delay) : 200;
  for (let i = 0; i < attempts; i += 1) {
    const result = await submitSend(site, inputEl, { buttonTimeout: i === 0 ? 600 : delayMs });
    if (result.submitted) return true;
    if (i < attempts - 1) await sleep(delayMs);
  }
  return false;
}
