// Bridge the existing native page to the shared browser client.
import { startSync } from "../../client/sync.js";
startSync({ ...window.agentBoardConfig, getEditor: () => window.excalidrawZHelper });
