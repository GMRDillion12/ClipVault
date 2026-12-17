import { useSyncExternalStore } from "react";
import { engine } from "../sync.ts";

export const useSync = () => useSyncExternalStore(engine.subscribe, engine.getSnapshot);
