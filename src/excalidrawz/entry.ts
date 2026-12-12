import { frameShot, interpolateCamera } from "../canvas/camera.ts";
import { flowPoint } from "../canvas/motion.ts";
import "./sync.js";

Object.assign(globalThis, { agentBoardFlowPoint: flowPoint, agentBoardCamera: { frameShot, interpolateCamera } });
