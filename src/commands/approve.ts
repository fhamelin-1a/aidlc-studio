import * as vscode from 'vscode';
import { StateManager } from '../services/stateManager';

/**
 * Stage review and approval. Approvals are the person's replies in the
 * workflow chat, answered through the framework's gate system: these commands
 * open the review in the AIDLC Questions tab, which sends the reply.
 */
export class ApproveCommand {
  constructor(
    private readonly stateManager: StateManager,
    private readonly outputChannel: vscode.OutputChannel,
    private readonly onApprovalChange: () => void
  ) {}

  /**
   * Opens the AIDLC Questions tab in review mode for the stage awaiting
   * approval: rendered documents plus Approve / Request changes / Other, sent
   * to the workflow chat.
   */
  async openReview(stageId?: string): Promise<void> {
    const state = await this.stateManager.getCurrentState();
    const stage = stageId
      ? state?.stages.find((s) => s.id === stageId)
      : state?.stages.find((s) => s.status === 'awaiting-approval');
    if (!stage || stage.status !== 'awaiting-approval') {
      vscode.window.showInformationMessage('No stage is awaiting approval.');
      return;
    }
    this.onApprovalChange();
    await vscode.commands.executeCommand('amadeus-aidlc.openQuestions', { stageSlug: stage.slug, review: true });
  }

  /**
   * Guide user to skip in chat.
   */
  async skipStage(_stageId?: string): Promise<void> {
    await vscode.env.clipboard.writeText('skip');
    vscode.window.showInformationMessage(
      'Copied "skip" to clipboard. Paste in Kiro chat to skip the current stage.'
    );
  }
}
