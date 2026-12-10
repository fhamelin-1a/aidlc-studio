# Changelog

All notable changes to AIDLC Studio are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **AIDLC Questions** tab (`Answer Questions`): renders the active intent's
  `*-questions.md` files as forms (single/multi choice, "Other", comments) and
  writes only the `[Answer]:` lines the person edited. Answers autosave; saving
  pauses while the agent works, and a per-question merge (Keep my answer / Use
  the file's) handles questions the agent changed meanwhile. Files of stages
  that are not in progress are read-only.
- From the tab: ask about or challenge a question, suggest a missing question,
  continue the workflow once every question is answered, and reply to a stage
  approval gate (Approve / Request changes / free reply) or to Code
  Generation's Plan Approval with its exact labels.
- Chat bridge for those prompts: sent directly to the workflow's chat session
  when the host supports it, otherwise placed in the chat input (press Enter),
  otherwise copied to the clipboard. Configurable with
  `amadeus-aidlc.questions.promptDelivery`.
- Optional notification when the agent writes unanswered questions
  (`amadeus-aidlc.questions.notify`).
- **Intent view** (click an intent in the Intents panel): read-only summary of
  what the workflow is waiting for (engine block with its recovery options,
  approval, plan approval, open questions, agent working), stage progress,
  code written (from `source-manifest.json` and git), documents, and the
  audit trail grouped by stage run. Inactive intents get an inline
  "Switch to This Intent" action.
- **Go Back to This Stage…** (Stages panel context menu): previews a jump with
  the engine's read-only `aidlc engine jump resolve` (this stage and
  everything after, or only this stage), lists the stages and approvals that
  come up again, lets you pick Keep / Modify / Redo per stage, and sends the
  command with your reason to the workflow chat after confirmation. Jumps
  appear in the Intent view timeline.

### Fixed

- The workspace's own `aidlc/` records are no longer packaged into the VSIX.

### Changed

- Approve Stage, Request Changes and Review Artifact now open the approval
  view of the Questions tab instead of copying a reply to the clipboard.
- Open-source readiness: rewrote `README.md`, added `CODE_OF_CONDUCT.md`,
  `CHANGELOG.md`, issue/PR templates, and removed internal-only files.

## [0.3.0]

### Added

- AI-DLC variant selector during setup. The **AWS** variant is the default; the
  **Amadeus** variant is available as an option.
- AWS variant installs through the native installer (`install.sh` /
  `install.ps1`) followed by `aidlc config --harness kiro-ide`; the Amadeus
  variant installs by cloning the repo and copying the framework into place.
- Extension self-update: checks GitHub releases and can download and install the
  latest `.vsix`.

### Changed

- The variant is chosen only during Setup. There is no persistent post-install
  selector and changing it does not trigger an automatic reinstall.

## [0.2.0]

### Added

- Analytics dashboard webview with per-intent analytics.
- Dependency graph: a force-directed, draggable node-link view of workflow
  relationships.
- Timeline view, Welcome page, and agent dashboard.
- `bun` installer that configures PATH for non-interactive shells on macOS and
  Windows.

### Changed

- Artifacts view shows only real framework files that exist on disk.
- Phase completion logic now accounts for both completed and skipped stages and
  surfaces the active scope.
- System view reordered (Setup, bun, Health, AIDLC Version, Extension,
  Analytics, Documentation) and the framework version row renamed to
  **AIDLC Version**.

## [0.1.0]

### Added

- Initial release of AIDLC Studio for Kiro / VS Code.
- Guided setup that clones and installs the AI-DLC framework.
- System view with setup, health (`/aidlc --doctor`), and version status.
- Workflow Progress, Stages, Artifacts, and Intents tree views.
- Stage approval UI (approve, request changes, skip) and artifact review.
- Read-only companion over AI-DLC framework files the extension reads
  framework state and never writes to framework or user project files.

[Unreleased]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/AmadeusITGroup/aidlc-studio/releases/tag/v0.1.0
