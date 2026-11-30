"use strict";

/** 折叠所有空白后比较：编辑器回填 <p>/<br> 结构时，逐字比对必然失败。 */
function compactText(text) {
  return String(text || "").replace(/\s+/g, "").trim();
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
 * 写入编辑器：按 粘贴 → execCommand → DOM 覆盖 的顺序尝试，
 * 每一步都要回读校验，校验不过才降级，避免一上来就破坏编辑器状态。
 */
async function setContentEditableValue(el, text, _siteId = "") {
  focusEditable(el);

  const attempts = [
    () => {
      selectAllContents(el);
      return pasteTextIntoEditable(el, text);
    },
    () => execCommandInsertText(el, text),
    () => {
      replaceEditableContents(el, text);
      dispatchFallbackInputEvents(el);
      return true;
    }
  ];

  for (const attempt of attempts) {
    let accepted = false;
    try {
      accepted = attempt() !== false;
    } catch (_error) {
      accepted = false;
    }
    if (!accepted) continue;

    // 编辑器（ProseMirror）异步处理输入，留一点时间再回读。
    await sleep(60);
    if (editableMatches(el, text)) return true;
  }

  return editableMatches(el, text);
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

/**
 * 提交：等发送按钮真正可用再点，等不到才退化为合成 Enter。
 * 返回结构里带 via，上层据此上报真实结果，不再一律上报成功。
 */
async function submitSend(site, inputEl, options = {}) {
  const buttonTimeout = Number(options.buttonTimeout) > 0 ? Number(options.buttonTimeout) : 2500;
  const button = await waitFor(
    () => queryDeepFirstVisibleEnabled(site.sendSelectors || []),
    { timeout: buttonTimeout, interval: 80 }
  );

  if (button) {
    button.click();
    return { submitted: true, via: "button" };
  }

  if (!inputEl) {
    return { submitted: false, via: "none", reason: "send-control-not-found" };
  }

  focusEditable(inputEl);
  dispatchEnterKey(inputEl);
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
