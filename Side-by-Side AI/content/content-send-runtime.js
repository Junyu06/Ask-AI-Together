"use strict";

function notifyExtension(message) {
  try {
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage(message);
    }
  } catch (_e) {
    /* ignore */
  }
}

function postSendProgress(requestId, siteId, phase, extra = {}) {
  if (!requestId || !siteId) return;
  if (typeof oaDebug === "function") oaDebug({ stage: "phase", site: siteId, phase, ...extra });
  notifyExtension({
    type: "OA_SEND_PROGRESS",
    payload: {
      requestId,
      siteId,
      phase,
      ...extra
    }
  });
}

function makeContentRuntimeOutcome(status, fields = {}) {
  const runtime = globalThis.__ASK_AI_TOGETHER_RUNTIME__;
  if (runtime?.makeOutcome) return runtime.makeOutcome(status, fields);
  return {
    ok: status === "response-found" || status === "response-empty" || status === "send-submitted",
    status,
    timestamp: Date.now(),
    ...fields
  };
}

function effectiveContentSiteId(site, packet = {}) {
  const detectedSiteId = String(site?.id || "").trim();
  const configuredSiteId = String(packet?.siteId || packet?.providerId || "").trim();
  if ((!detectedSiteId || detectedSiteId === "generic") && configuredSiteId) return configuredSiteId;
  return detectedSiteId || configuredSiteId || "generic";
}

function siteBusySignal(site) {
  const selectors = Array.isArray(site?.busySelectors) ? site.busySelectors : [];
  if (!selectors.length) return false;
  try {
    return Boolean(queryDeepAll(selectors).find(isVisible));
  } catch (_error) {
    return false;
  }
}

function captureSendSnapshot(site, inputEl) {
  const replyNodes = collectReplyNodes(site, inputEl);
  return {
    replyCount: replyNodes.length,
    latestReply: normalizeEditableText(extractLatestResponseText()),
    inputValue: readInputValue(inputEl),
    busy: siteBusySignal(site)
  };
}

function hasPageAcknowledgedSend(before, after, message) {
  const expected = normalizeEditableText(message).trim();
  const beforeInput = normalizeEditableText(before?.inputValue || "").trim();
  const afterInput = normalizeEditableText(after?.inputValue || "").trim();

  if (after.replyCount > before.replyCount) return true;
  // 站点进入“生成中”状态（如 ChatGPT 的 stop-button）也算提交成功。
  if (after.busy && !before.busy) return true;
  if (after.latestReply && after.latestReply !== before.latestReply) return true;
  // 基线快照现在取在注入之后，所以输入框被清空就是最直接的提交信号。
  if (expected && afterInput !== expected) return true;
  if (!expected && afterInput !== beforeInput) return true;
  return false;
}

function waitForSendAcknowledgement(site, inputEl, message, baseline, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let settled = false;
    let timeoutId = 0;
    let observer = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (observer) observer.disconnect();
      if (timeoutId) window.clearTimeout(timeoutId);
      resolve(value);
    };

    const inspect = () => {
      const currentInput = findFirst(site.inputSelectors) || inputEl;
      const snapshot = captureSendSnapshot(site, currentInput);
      if (hasPageAcknowledgedSend(baseline, snapshot, message)) {
        finish(true);
      }
    };

    timeoutId = window.setTimeout(() => finish(false), timeoutMs);
    // 流式输出时 MutationObserver 会高频触发，节流避免每个字符都跑一次全树扫描。
    let lastInspectAt = 0;
    observer = new MutationObserver(() => {
      const now = Date.now();
      if (now - lastInspectAt < 150) return;
      lastInspectAt = now;
      inspect();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true
    });

    window.setTimeout(() => inspect(), 120);
    window.setTimeout(() => inspect(), 500);
    window.setTimeout(() => inspect(), 1200);
  });
}

async function sendPrompt(packet) {
  const site = currentSite() || GENERIC_SITE;
  const providerId = effectiveContentSiteId(site, typeof packet === "object" ? packet : {});
  const message = typeof packet === "string" ? packet : String(packet?.message || "");
  const files = Array.isArray(packet?.files) ? packet.files : Array.isArray(packet?.images) ? packet.images : [];
  const requestId = String(packet?.requestId || "");

  if (files.length) {
    postSendProgress(requestId, providerId, "capability-unsupported", { reason: "attachments-unsupported" });
    return makeContentRuntimeOutcome("capability-unsupported", {
      action: "sendPrompt",
      requestId,
      providerId,
      capabilities: [
        {
          siteId: providerId,
          supportsAttachments: false,
          attachmentMode: "unsupported"
        }
      ]
    });
  }

  let inputEl = findFirst(site.inputSelectors);
  if (!inputEl) {
    // iframe 里站点常常还没 hydration 完（ChatGPT 冷启动尤其慢），
    // 广播往往在页面刚加载时就发出，这里必须给足等待时间。
    inputEl = await waitFor(() => findFirst(site.inputSelectors), { timeout: 9000, interval: 200 });
  }
  if (!inputEl) {
    if (typeof oaDebug === "function") {
      oaDebug({
        stage: "input-missing",
        site: providerId,
        readyState: document.readyState,
        title: String(document.title || "").slice(0, 60),
        bodyLen: String(document.body?.innerText || "").length,
        editables: document.querySelectorAll('[contenteditable="true"]').length,
        textareas: document.querySelectorAll("textarea").length,
        selectors: (site.inputSelectors || []).join(" | ")
      });
    }
    postSendProgress(requestId, providerId, "failed", { reason: "input-not-found" });
    return makeContentRuntimeOutcome("input-injection-failed", {
      action: "sendPrompt",
      requestId,
      providerId,
      reason: "input-not-found"
    });
  }

  postSendProgress(requestId, providerId, "injecting");

  const hasText = message.length > 0;
  if (hasText) {
    let injected = await setInputValue(inputEl, message, site.id);
    if (!injected) {
      // 编辑器可能吞掉了第一次输入（ProseMirror 回滚 / React 未就绪），再试一次。
      await sleep(250);
      injected = await setInputValue(inputEl, message, site.id);
    }
    if (!injected) {
      postSendProgress(requestId, providerId, "failed", { reason: "editor-rejected-text" });
      return makeContentRuntimeOutcome("input-injection-failed", {
        action: "sendPrompt",
        requestId,
        providerId,
        reason: "editor-rejected-text"
      });
    }
  } else {
    inputEl.focus();
  }

  // 基线快照必须取在注入之后：这样“输入框被清空”才能作为提交成功信号。
  const beforeSnapshot = captureSendSnapshot(site, inputEl);
  if (typeof oaDebug === "function") {
    oaDebug({
      stage: "after-inject",
      site: providerId,
      probe: typeof probeSendControls === "function" ? probeSendControls(site) : null,
      inject: globalThis.__oaLastInject || null,
      inputLen: normalizeEditableText(readInputValue(inputEl)).length,
      msgLen: message.length
    });
  }

  const submit = await submitSend(site, inputEl, { buttonTimeout: 3000 });
  if (!submit.submitted) {
    postSendProgress(requestId, providerId, "failed", { reason: submit.reason || "submit-failed" });
    return makeContentRuntimeOutcome("send-failed", {
      action: "sendPrompt",
      requestId,
      providerId,
      reason: submit.reason || "submit-failed"
    });
  }

  if (typeof rememberSubmittedPromptText === "function") {
    rememberSubmittedPromptText(message);
  }
  postSendProgress(requestId, providerId, "submitted", { via: submit.via });
  const acknowledged = await waitForSendAcknowledgement(site, inputEl, message, beforeSnapshot, 5000);
  postSendProgress(requestId, providerId, acknowledged ? "acknowledged" : "submitted-unacknowledged", {
    via: submit.via
  });
  return makeContentRuntimeOutcome(acknowledged ? "response-found" : "send-submitted", {
    action: "sendPrompt",
    requestId,
    providerId,
    via: submit.via,
    reason: acknowledged ? undefined : "acknowledgement-pending"
  });
}

function clickByText() {
  const keywords = ["新聊天", "新对话", "新建对话", "new chat", "new conversation"];
  const nodes = Array.from(document.querySelectorAll("button, a, div[role='button'], [aria-label], [title]"));
  const target = nodes.find((node) => {
    if (!isVisible(node)) return false;
    const text = `${node.textContent || ""} ${node.getAttribute("aria-label") || ""} ${node.getAttribute("title") || ""}`
      .toLowerCase()
      .trim();
    return keywords.some((kw) => text.includes(kw.toLowerCase()));
  });
  if (!target) return false;
  target.click();
  return true;
}

function newChat() {
  const site = currentSite();
  if (!site) return;

  const targetUrl = String(site.newChatUrl || site.homeUrl || `${location.origin}/`).trim();
  if (targetUrl) {
    if (location.href === targetUrl) {
      location.reload();
      return;
    }
    location.href = targetUrl;
    return;
  }

  if (clickFirstVisible(site.newChatSelectors || [])) return;
  if (clickByText()) return;

  location.href = site.homeUrl || `${location.origin}/`;
}
