import type { SessionRecord } from "../api";
import { PageHeader } from "../shared";
import { SessionExplorer } from "../components/SessionList";
import type { Nav } from "../app";

export function Sessions(props: { sessions: SessionRecord[]; now: number; nav: Nav }) {
  return (
    <div class="page sessions-page">
      <PageHeader
        title="Sessions"
        actions={<button class="btn primary" onClick={() => props.nav("launcher")}>New session</button>}
      />
      <SessionExplorer sessions={props.sessions} now={props.now} nav={props.nav} />
    </div>
  );
}
