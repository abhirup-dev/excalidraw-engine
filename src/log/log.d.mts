export declare const DEBUG: boolean;
export declare function logDir(env?: NodeJS.ProcessEnv): string;
export declare function logger(component: string): ((msg: string) => void) & {
  debug: (msg: string) => void;
  file: string;
};
export declare function brief(value: unknown, max?: number): string;
