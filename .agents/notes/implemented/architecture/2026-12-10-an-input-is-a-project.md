# Agent Note: An input document is a project, and the step lives with the Session

Status: implemented

English | [中文](2026-12-10-an-input-is-a-project.zh.md)

## Problem

A project ran one process. Its `yxspec.json` named one stage model, its products landed in one `project/` tree, and the page that drew it drew one flow — while a real delivery performs that process against several documents at once: a customer specification, a platform one, a package from another team. Each owes the whole chain rather than a slice of a shared one, and nothing in the framework could say so: the artifacts of two inputs share every declared path, the ledger answers per path, and the gate reads one active step per agent.

The step had a second problem of its own. It lived in a per-agent map in the domain service, and a Host restart rebuilds every agent and mints each a new identity — so after a restart no agent had a step, the input gate had nothing to apply, and the flow quietly stopped being gated at all. That is the deadlock the repair stop was written to end, one restart later.

## Decision

**An input's instance is a tree.** `inputs` in a project's `yxspec.json` names them — id, title, the document it was read from, and the tree that runs it — and `addInput` creates one: the skeleton a process writes into, a declaration seeded from the project's own settings (the same caliber, bindings, and adoptions, and no inputs of its own), and the document copied in beside them. The statement is recorded in domain storage rather than written back to the project's hand-maintained file, the way recorded adoptions are; `removeInput` drops the statement alone, leaving the tree and every product as evidence.

Nothing in the model, the ledger, the gate, or the stage driver learned about instances. The services that read a project already resolve per tree — `YxspecProjects` mounts a project's domain and ledger by tree, and a Session's calls resolve through the directory it works in — so two inputs are two projects, two ledgers, two flows, and the two-argument seam they share stays exactly as it was. The UI follows the same split: the Environment page lists the inputs, a row opens the panel it always drew, and the panel is handed the input's own loader; the Config page adds and drops them, and registering the created tree as a project of its own is the client's step, exactly as it is for the project the onboarding wizard creates.

**The project's own flow is an input too**, recorded under the id `.` rather than declared: it is the flow a delivery starts with, before any document has been added, and the roster has to name it the way it names the ones added later. Its name and its document are the operator's, written together where that document is chosen — the wizard's specification step — and renameable afterwards on the Config page's inputs section, because a name derived from the file name is a guess every other surface would then show as if it had been chosen.

**The step is remembered against the Session**, in its own domain table, written behind the synchronous `setActiveStep` that every caller and spec already holds. A restart rebuilds the agent but not the Session, so the record is what arms the gate again; a deployment that mounts no domain storage keeps the in-memory behaviour it had.

**A frozen ❄ step is the one a jump may not cross.** Skipping is otherwise the sanctioned way past a step the flow cannot run — the ledger keeps the skipped products missing, so the skip stays visible — but a frozen step is a human's sign-off, and the cells say it may not be skipped. The driver asks `ctx.approval` when a jump's skipped range holds one, naming the step, and refuses on anything but a grant.

## Alternatives considered

**Instance-prefixed paths inside one tree** (`project/runs/<name>/…`) with the stage model templated per instance. It keeps one tree, one project, and one Session, and it was rejected for what it costs: the ledger, the gate, the driver, and the Remote view would each have to learn an instance dimension, every declared path would become a template, and the products an existing project already landed would have to move — for a property (sharing one tree) nobody wants and at the price of the isolation that makes two inputs independent. The tree-per-input version reuses the per-project resolution that already exists.

**One flow with an input filter.** The cheapest answer, and it cannot express the requirement: the artifacts of two inputs collide on every declared path, so a second input would inherit the first one's products and its completion.

**Keying the step record by agent.** It is the key the in-memory map uses, and it cannot survive the restart the record exists for: the agent object is rebuilt and re-minted, so the record would be read by nobody.

**Gating every jump, not only the frozen ones.** Written first, and it broke the guarantee the driver's own spec pins — that an explicit jump is the way past a step that cannot run — which is also one of the three routes the repair stop offers. A jump over an ordinary step is visible in the ledger; a jump over a ❄ point is a signature nobody gave.

## Consequences

A project's cost grows with its inputs: each is a tree, a project registration, and its own Sessions — which is the model stated plainly rather than a defect. A deployment serves more projects than before, and the sidebar lists them.

The caliber, the bindings, and the adoptions a project declares are copied into each instance's declaration when it is created; changing them later means editing the instances a project owns, because an instance reads its own file.

An input added before this page existed is not registered as a project until something asks for it: `startInstanceSession` registers the tree on the spot, so the roster and the process view work either way.

## Testing

The domain's specs pin the input declaration, the recorded inputs beside it, and the step record: a step taken before a restart is read after it, by an agent of the same Session and no other; a cleared step is not; a deployment without domain storage keeps the in-memory behaviour. The API's pin the roster's progress, an input whose tree is not there yet, creation (skeleton, seeded declaration, copied document, record), removal that leaves the products, and the input-scoped detail read. The client's pin the roster, the dialog reading the row's own tree, the start-session entry, and the addition path. The driver's pin the frozen-step jump: refused without the operator, carried with them.
