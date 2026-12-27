/**
 * How the council changes who may vote (see eligibility.ts): a form, a step to confirm, and the Undo. Not part of the
 * menus of the console because those are about a tournament, and the time poll comes before it. Everything is decided
 * under the service's lock, by the number as it is then and by whether they are in the council then.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import type { GamemodeConfig } from '../../types';
import { inlineName } from '../format';
import { NOT_COUNCIL, Panel } from './council';
import type { CycleData } from './cycle_data';
import { describeRule } from './cycle_decisions';
import {
  ELIGIBILITY_TEXT,
  isMinimum,
  MAX_MIN_MATCHES,
  minimumOf,
  ruleActionsOf,
  withoutRule,
  withRule,
} from './eligibility';
import { buttonId } from './ids';
import type { ButtonAction, ButtonContext } from './service';
import { undoRow } from './weekly_render';

export interface RuleHost {
  gamemode: GamemodeConfig;
  now(): number;
  read(): Promise<CycleData>;
  /** Changes the data of the gamemode under the lock; null: no change. */
  change(change: (data: CycleData) => CycleData | null): Promise<unknown>;
  mayDecide(interaction: ButtonContext['interaction']): boolean;
  /** Something was decided: its post and what shows the rule are due. */
  decided(): void;
}

const CHANGED = 'Somebody changed it since this was shown. Nothing was changed; open it again to see how it is now.';

export class RuleDesk {
  constructor(private readonly host: RuleHost) {}

  actions(): Record<string, ButtonAction> {
    const council = { councilOnly: true, whenOver: true, anyComponent: true };
    return {
      qs: { ...council, form: (id) => this.form(id), run: async () => 'The form did not open. Please try again.' },
      qv: { ...council, run: (context) => this.preview(context) },
      qc: { ...council, ownPanel: true, run: (context) => this.confirm(context) },
      qu: { ...council, run: (context) => this.undo(context) },
    };
  }

  private form(id: string): ModalBuilder {
    return new ModalBuilder()
      .setCustomId(buttonId(id, 'qv'))
      .setTitle('Who may vote')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId('matches')
            .setLabel('Rated queue matches needed')
            .setPlaceholder(`0 to ${MAX_MIN_MATCHES}; 0: everybody may vote`)
            .setStyle(TextInputStyle.Short)
            .setMinLength(1)
            .setMaxLength(4),
        ),
      );
  }

  private async preview({ interaction, tournamentId }: ButtonContext): Promise<Panel> {
    if (!interaction.isModalSubmit()) return 'Open the form with the button.';
    const typed = interaction.fields.getTextInputValue('matches').trim();
    if (!/^\d{1,4}$/.test(typed) || !isMinimum(Number(typed))) {
      return `That has to be a whole number from 0 to ${MAX_MIN_MATCHES}. Nothing was changed.`;
    }
    const after = Number(typed);
    const before = minimumOf(await this.host.read(), this.host.gamemode);
    if (after === before) return `It is like this already: ${ELIGIBILITY_TEXT.rule(before)} may vote.`;
    return {
      content: [
        `**Confirm:** From now on **${ELIGIBILITY_TEXT.rule(after)}** may vote and contribute`,
        `• So far: ${ELIGIBILITY_TEXT.rule(before)}. Only matches in the queues of this gamemode count.`,
        '• It is about the time poll, the maps and the council election of the coming weeks.',
        '• It holds for polls and tournaments that open after it. A poll that is open and a tournament that is there ' +
          'already keep the rule they opened with, and the votes in them count as before.',
        '↩️ Undo brings the number back that was there before.',
      ].join('\n'),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(buttonId(tournamentId, 'qc', `${after}.${before}`))
            .setLabel('Confirm')
            .setStyle(ButtonStyle.Success),
        ),
      ],
    };
  }

  private async confirm({ interaction, tournamentId, arg }: ButtonContext): Promise<string> {
    const [after, before] = (/^\d{1,4}\.\d{1,4}$/.test(arg ?? '') ? (arg as string) : '').split('.').map(Number);
    if (before === undefined || !isMinimum(after)) return CHANGED;
    return this.decide(interaction, (data, at) => {
      if (minimumOf(data, this.host.gamemode) !== before || after === before) return CHANGED;
      return {
        data: withRule(data, { at, by: interaction.user.id, before, after, on: tournamentId }),
        answer: `✅ Now **${ELIGIBILITY_TEXT.rule(after)}** may vote and contribute in what opens from now on. It is posted in the council channel with an **Undo** button.`,
      };
    });
  }

  private undo({ interaction, arg }: ButtonContext): Promise<string> {
    return this.decide(interaction, (data, at) => {
      const next = withoutRule(data, arg, interaction.user.id, at, this.host.gamemode);
      if (!next) return 'That was undone already, or there is nothing to undo here.';
      return {
        data: next,
        answer: `Undone: **${ELIGIBILITY_TEXT.rule(minimumOf(next, this.host.gamemode))}** may vote and contribute in what opens from now on.`,
      };
    });
  }

  /** /tournament_undo with the id of such a decision: the button that takes it back. */
  async undoPanel(id: string): Promise<Panel> {
    const actions = ruleActionsOf(await this.host.read());
    const action = actions.find((candidate) => candidate.id === id);
    if (!action) return `There is no decision \`${inlineName(id, 20)}\` that could be undone.`;
    if (action.undoneBy) return 'That was undone already.';
    return {
      content: `Undo \`${id}\`: <@${action.by}> ${describeRule(action, actions)}.`,
      components: [undoRow(action.on, 'qu', id)],
    };
  }

  private async decide(
    interaction: ButtonContext['interaction'],
    change: (data: CycleData, now: number) => string | { data: CycleData; answer: string },
  ): Promise<string> {
    const found: { outcome: ReturnType<typeof change> } = { outcome: NOT_COUNCIL };
    await this.host.change((data) => {
      found.outcome = this.host.mayDecide(interaction) ? change(data, this.host.now()) : NOT_COUNCIL;
      return typeof found.outcome === 'string' ? null : found.outcome.data;
    });
    const { outcome } = found;
    if (typeof outcome === 'string') return outcome;
    this.host.decided();
    return outcome.answer;
  }
}
