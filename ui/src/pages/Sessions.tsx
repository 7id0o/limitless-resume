import type { SessionRecord } from "../api";
import { Icon, PageHeader } from "../shared";
import { SessionExplorer } from "../components/SessionList";
import type { Nav } from "../app";

export function Sessions(props: { sessions: SessionRecord[]; now: number; nav: Nav }) {
  return (
    <div class="page sessions-page">
      <PageHeader
        eyebrow="Workspace"
        title="Sessions"
        subtitle="Every supervised conversation, separated into live work and history. Opening a row shows the recovery plan, exact identity, process evidence and controls."
        actions={<button class="btn primary" onClick={() => props.nav("launcher")}><Icon name="plus" size={15} />New session</button>}
      />
      <SessionExplorer sessions={props.sessions} now={props.now} nav={props.nav} />
    </div>
  );
}
