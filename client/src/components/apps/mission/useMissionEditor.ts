/**
 * Editor state for one mission: the working copy, the last-saved snapshot and
 * an undo/redo history. Every edit goes through `edit`, so any change (delete,
 * move, pattern, import) is undoable; typing in a field is coalesced into one
 * history step per field.
 */
import { useCallback, useMemo, useReducer } from "react";
import { DEFAULT_SETTINGS, type MissionPlan } from "@shared/mission";

export interface Snapshot {
  name: string;
  plan: MissionPlan;
}

interface State {
  missionId: number | null;
  revision: number;
  current: Snapshot;
  saved: string;
  past: Snapshot[];
  future: Snapshot[];
  /** Coalescing key of the last edit and when it happened. */
  lastKey: string | null;
  lastAt: number;
}

type Action =
  | { type: "load"; missionId: number | null; revision: number; snapshot: Snapshot }
  | { type: "edit"; next: Snapshot; key?: string }
  | { type: "saved"; revision: number; snapshot: Snapshot }
  | { type: "undo" }
  | { type: "redo" };

const HISTORY_LIMIT = 100;
const COALESCE_MS = 1200;

export const emptyPlan = (): MissionPlan => ({ settings: { ...DEFAULT_SETTINGS }, waypoints: [], fences: [], rally: [] });
const serialize = (s: Snapshot) => JSON.stringify(s);

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "load":
      return {
        missionId: action.missionId,
        revision: action.revision,
        current: action.snapshot,
        saved: serialize(action.snapshot),
        past: [],
        future: [],
        lastKey: null,
        lastAt: 0,
      };
    case "saved":
      return { ...state, revision: action.revision, saved: serialize(action.snapshot) };
    case "edit": {
      const now = Date.now();
      const coalesce = action.key != null && action.key === state.lastKey && now - state.lastAt < COALESCE_MS;
      return {
        ...state,
        current: action.next,
        past: coalesce ? state.past : [...state.past, state.current].slice(-HISTORY_LIMIT),
        future: [],
        lastKey: action.key ?? null,
        lastAt: now,
      };
    }
    case "undo": {
      const previous = state.past.at(-1);
      if (!previous) return state;
      return { ...state, current: previous, past: state.past.slice(0, -1), future: [state.current, ...state.future], lastKey: null };
    }
    case "redo": {
      const next = state.future[0];
      if (!next) return state;
      return { ...state, current: next, past: [...state.past, state.current], future: state.future.slice(1), lastKey: null };
    }
  }
}

export function useMissionEditor() {
  const [state, dispatch] = useReducer(reducer, undefined, () => {
    const snapshot = { name: "", plan: emptyPlan() };
    return { missionId: null, revision: 0, current: snapshot, saved: serialize(snapshot), past: [], future: [], lastKey: null, lastAt: 0 };
  });

  const load = useCallback(
    (missionId: number | null, revision: number, snapshot: Snapshot) => dispatch({ type: "load", missionId, revision, snapshot }),
    []
  );
  const markSaved = useCallback((revision: number, snapshot: Snapshot) => dispatch({ type: "saved", revision, snapshot }), []);

  /** Apply a change to the plan. `key` merges rapid edits of the same field into one undo step. */
  const editPlan = useCallback(
    (update: (plan: MissionPlan) => MissionPlan, key?: string) =>
      dispatch({ type: "edit", next: { name: state.current.name, plan: update(state.current.plan) }, key }),
    [state.current]
  );
  const setName = useCallback(
    (name: string) => dispatch({ type: "edit", next: { ...state.current, name }, key: "name" }),
    [state.current]
  );
  const undo = useCallback(() => dispatch({ type: "undo" }), []);
  const redo = useCallback(() => dispatch({ type: "redo" }), []);

  const dirty = useMemo(() => serialize(state.current) !== state.saved, [state.current, state.saved]);

  return {
    missionId: state.missionId,
    revision: state.revision,
    name: state.current.name,
    plan: state.current.plan,
    dirty,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    load,
    markSaved,
    editPlan,
    setName,
    undo,
    redo,
  };
}

export type MissionEditor = ReturnType<typeof useMissionEditor>;
