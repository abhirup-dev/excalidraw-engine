import type { Thread } from "./model";

export type State = {
  threads: Thread[];
  active: string | null;
  composing: boolean;
  targets: { id: string; label: string }[];
  visible: boolean;
  picking: boolean;
  changing: boolean;
  layer: boolean;
  status: "" | "connecting" | "offline";
};
export type Actions = {
  previous(): void;
  undoJump(): boolean;
  close(): void;
  newThread(): void;
  toggleLayer(): void;
  reattach(id: string): void;
  copy(): void;
  select(id: string | null): void;
  focus(ids: string[]): void;
  pick(): void;
  cancelPick(): void;
  submit(text: string, links: string[]): boolean;
  edit(messageId: string, text: string, links: string[]): boolean;
  remove(messageId: string): void;
  resolve(id: string): void;
  label(id: string): string;
  resized(): void;
};
