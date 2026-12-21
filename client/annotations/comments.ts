// Standalone ExcalidrawZ documents have a file ID and no live board session.
import { ensureComments } from "./overlay";

window.toggleAgentComments = (file, targetId) => {
  const key = "agentboards:review:v1:" + file;
  const comments = ensureComments(file, window.excalidrawZHelper._api, {
    current: () => localStorage.getItem(key),
    submit(value) {
      localStorage.setItem(key, value);
      return true;
    },
    listen(refresh, signal) {
      window.addEventListener("storage", (event) => {
        if (event.key === key || event.key === null) refresh();
      }, { signal });
    },
  });
  if (targetId) comments.open(targetId);
  else comments.toggle();
};
