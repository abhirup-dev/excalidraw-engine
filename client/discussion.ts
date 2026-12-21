import { discussionMessageSchema, discussionReplySchema } from "../src/protocol/discussion";
import { MAX_REVIEW } from "../src/protocol/ops";
import { commentDiff } from "../src/protocol/comments";
import { readReview } from "./annotations/model";
import { randomId } from "./id";
import { ensureComments, type Editor } from "./annotations/overlay";

function reviewStatus(connecting: boolean) {
  if (window.reviewConnecting === connecting) return;
  window.reviewConnecting = connecting;
  window.dispatchEvent(new Event("review-connection"));
}

export function discussionSession(
  editor: Editor,
  socketUrl: string,
  reviewScope: string,
  notice: (message: string) => void,
) {
  reviewStatus(true);
  function comments() {
    return ensureComments(reviewScope, editor, {
      current, submit,
      listen: (refresh, signal) => window.addEventListener("review-changed", refresh, { signal }),
    });
  }
  function current() { return currentReview; }
  let socket: WebSocket | undefined;
  let retry: number | undefined;
  const reviewKey = "agentboards:drafts:" + reviewScope;
  let currentReview: string | null = null;
  const pendingKey = reviewKey + ":pending";
  let version = -1,
    epoch = "";
  function submit(value: string) {
    if (new TextEncoder().encode(value).length > MAX_REVIEW) {
      notice("Discussion is too large to sync.");
      return false;
    }
    if (socket?.readyState !== 1 || version < 0 || localStorage.getItem(pendingKey)) return false;
    const next = readReview(value);
    const msg = JSON.stringify({
      epoch,
      version,
      requestId: randomId(),
      ops: commentDiff(readReview(currentReview), next),
      labels: next.labels,
    });
    localStorage.setItem(pendingKey, msg);
    socket.send(msg);
    currentReview = value;
    return true;
  }
  function onControl(ws: WebSocket, raw: unknown) {
    const frame = discussionReplySchema.safeParse(raw);
    if (!frame.success) {
      notice("Invalid discussion response.");
      return;
    }
    const { review, accepted, rejected, error } = frame.data;
    let saved = localStorage.getItem(pendingKey);
    let pending;
    if (saved) {
      try {
        pending = discussionMessageSchema.parse(JSON.parse(saved));
      } catch {
        localStorage.setItem(reviewKey + ":conflict:" + Date.now(), saved);
        localStorage.removeItem(pendingKey);
        saved = null;
        notice("An unreadable draft was saved for recovery.");
      }
    }
    if (typeof rejected === "string") {
      if (!saved || pending?.requestId !== rejected) return;
      localStorage.setItem(`${reviewKey}:conflict:${Date.now()}:${rejected}`, saved);
      localStorage.removeItem(pendingKey);
      notice(`${error} Your draft was saved locally.`);
      if (review.epoch !== epoch || review.version < version) return;
    }
    version = review.version;
    epoch = review.epoch;
    reviewStatus(false);
    if (saved && pending && typeof rejected !== "string") {
      if (pending.requestId !== accepted) {
        if (epoch && epoch === pending.epoch && version === pending.version) {
          ws.send(saved);
          return;
        }
        localStorage.setItem(reviewKey + ":conflict:" + Date.now(), saved);
        notice("Another reviewer changed this discussion. Your draft was saved locally. Reopen comments to review.");
      }
      localStorage.removeItem(pendingKey);
    }
    // Acknowledging our own write must not replace the focused composer.
    if (review.value === currentReview) return;
    currentReview = review.value;
    if (!window.agentComments && currentReview) comments();
    else window.dispatchEvent(new Event("review-changed"));
  }
  function start() {
    if (socket) return;
    version = -1;
    const ws = new WebSocket(socketUrl);
    socket = ws;
    ws.onmessage = (event) => {
      if (ws !== socket) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        notice("Invalid discussion response.");
        return;
      }
      onControl(ws, data);
    };
    ws.onclose = () => {
      if (ws !== socket) return;
      socket = undefined;
      reviewStatus(true);
      retry = window.setTimeout(start, 1500);
    };
  }
  function stop() {
    if (window.currentReview === current) {
      delete window.currentReview;
      delete window.submitReview;
    }
    window.clearTimeout(retry);
    const ws = socket;
    socket = undefined;
    ws?.close();
  }
  window.currentReview = current;
  window.submitReview = submit;
  function toggle(targetId?: string) {
    if (targetId) comments().open(targetId);
    else comments().toggle();
  }
  return { start, stop, toggle };
}
