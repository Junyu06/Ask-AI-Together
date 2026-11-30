"use strict";

function findFirst(selectors) {
  return queryDeepFirst(selectors) || null;
}

function isVisible(el) {
  if (!el) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isEnabled(el) {
  if (!el) return false;
  if (el.disabled) return false;
  const ariaDisabled = String(el.getAttribute?.("aria-disabled") || "").toLowerCase();
  if (ariaDisabled === "true") return false;
  if (el.classList?.contains("disabled")) return false;
  return true;
}

function clickFirstVisible(selectors) {
  const target = queryDeepFirstVisible(selectors);
  if (!target) return false;
  target.click();
  return true;
}

function walkDeep(node, visitor) {
  visitor(node);
  const children = node.children ? Array.from(node.children) : [];
  for (const child of children) {
    walkDeep(child, visitor);
    if (child.shadowRoot) {
      walkDeep(child.shadowRoot, visitor);
    }
  }
}

/**
 * 按选择器优先级收集节点：先查当前根节点，再下钻 shadow root。
 * 相比逐节点 querySelectorAll 的写法，长会话页面（如 ChatGPT 数千节点）不会卡主线程。
 */
function queryDeepAll(selectors, root = document) {
  const list = Array.isArray(selectors) ? selectors.filter(Boolean) : [];
  const results = [];
  const seen = new Set();

  const push = (nodes) => {
    for (const node of nodes) {
      if (seen.has(node)) continue;
      seen.add(node);
      results.push(node);
    }
  };

  const collectFrom = (scope) => {
    if (!scope?.querySelectorAll) return;
    for (const selector of list) {
      try {
        push(scope.querySelectorAll(selector));
      } catch (_error) {
        // 忽略非法选择器，避免整批查询失败。
      }
    }
  };

  collectFrom(root);

  const shadowHosts = [];
  try {
    shadowHosts.push(...Array.from(root.querySelectorAll?.("*") || []));
  } catch (_error) {
    // ignore
  }
  for (const host of shadowHosts) {
    if (host.shadowRoot) collectFrom(host.shadowRoot);
  }

  return results;
}

function queryDeepFirst(selectors, root = document) {
  const all = queryDeepAll(selectors, root);
  return all.length ? all[0] : null;
}

function queryDeepFirstVisible(selectors, root = document) {
  const all = queryDeepAll(selectors, root);
  return all.find(isVisible) || null;
}

function queryDeepFirstVisibleEnabled(selectors, root = document) {
  const all = queryDeepAll(selectors, root);
  return all.find((el) => isVisible(el) && isEnabled(el)) || null;
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * 轮询等待条件成立，返回条件值；超时返回 null。
 * predicate 抛错视为未满足，避免一次异常打断整个发送流程。
 */
async function waitFor(predicate, options = {}) {
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 3000;
  const interval = Number(options.interval) > 0 ? Number(options.interval) : 60;
  const deadline = Date.now() + timeout;

  for (;;) {
    let value = null;
    try {
      value = predicate();
    } catch (_error) {
      value = null;
    }
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(interval);
  }
}

function clickFirstVisibleSelector(selectors) {
  const target = queryDeepFirstVisible(selectors);
  if (!target || target.disabled) return false;
  target.click();
  return true;
}
