import type { SessionRecord } from "../api";
import { Icon, PageHeader } from "../shared";
import { SessionExplorer } from "../components/SessionList";
import type { Nav } from "../app";

export function Sessions(props: { sessions: SessionRecord[]; now: number; nav: Nav }) {
  return (
    <div class="page sessions-page">
      <PageHeader
        title="Sessions"
        subtitle="Live sessions and their recovery state. Open a session for details and controls."
        actions={<button class="btn primary" onClick={() => props.nav("launcher")}><Icon name="plus" size={15} />New session</button>}
      />
      <SessionExplorer sessions={props.sessions} now={props.now} nav={props.nav} />
    </div>
  );
}
