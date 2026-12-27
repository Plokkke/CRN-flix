import { z } from 'zod';

import { MediaCredit, MESSAGE_FIELD, noticeOf, PolicyKind, PolicyMatch } from '@crn-flix/contracts';

export const creditsParamsSchema = z.object({
  /** Source departments that count (`Acting`, `Directing`, `Writing`, `Production`, `Creator`); empty = all. */
  departments: z.array(z.string()).default([]),
  /** Source jobs that count (`Director`, `Producer`…); empty = all. */
  jobs: z.array(z.string()).default([]),
  /** Cast only: ignore actors billed after this rank (0 = top billing). */
  maxBillingOrder: z.number().int().min(0).optional(),
  /** Shows only: ignore people credited on fewer episodes (guests). */
  minEpisodes: z.number().int().min(1).optional(),
  /** Cast only: whether a voice role (original or dubbed, the source does not tell) counts. */
  voices: z.enum(['count', 'ignore']).default('count'),
  message: z.string().optional(),
});

export const personEntrySchema = z.object({
  ref: z.string().min(1),
  name: z.string().min(1),
});

export type CreditsParams = z.infer<typeof creditsParamsSchema>;
export type PersonEntry = z.infer<typeof personEntrySchema>;

const JOB_LABELS: Record<string, string> = {
  Actor: 'Interprétation',
  Creator: 'Création',
  Director: 'Réalisation',
  Writer: 'Scénario',
  Screenplay: 'Scénario',
  Producer: 'Production',
  'Executive Producer': 'Production exécutive',
};

const isIn = (allowed: string[], value: string): boolean =>
  allowed.length === 0 || allowed.some((item) => item.toLowerCase() === value.toLowerCase());

/** The source tells a voice role in the character's name: `GERTY (voice)`, `Sam (voice, uncredited)`. */
const VOICE_MARK = /\([^()]*\bvoice\b/i;

const isVoiceRole = (credit: MediaCredit): boolean =>
  credit.department === 'Acting' && VOICE_MARK.test(credit.character ?? '');

function counts(credit: MediaCredit, params: CreditsParams): boolean {
  const billed =
    params.maxBillingOrder === undefined ||
    credit.billingOrder === null ||
    credit.billingOrder <= params.maxBillingOrder;
  const regular =
    params.minEpisodes === undefined || credit.episodeCount === null || credit.episodeCount >= params.minEpisodes;
  const heard = params.voices === 'count' || !isVoiceRole(credit);
  return isIn(params.departments, credit.department) && isIn(params.jobs, credit.job) && billed && regular && heard;
}

function roleLabel(credit: MediaCredit): string {
  const job = JOB_LABELS[credit.job] ?? credit.job;
  return credit.character ? `${job} (${credit.character})` : job;
}

function matchOf(person: PersonEntry, credits: MediaCredit[], message: string | undefined): PolicyMatch {
  const roles = [...new Set(credits.map(roleLabel))].join(', ');
  return {
    summary: `${person.name} (${roles})`,
    notice: noticeOf(`Ce titre implique ${person.name}`, message, [
      { type: 'facts', items: [{ label: 'Rôle', value: roles }] },
    ]),
  };
}

/**
 * Refuses the titles that credit a listed person in a role the rule targets. People are
 * matched by the metadata source's reference, never by name, so namesakes are left alone.
 * An entry is the person only: the rule's name tells the nature of the refusal, the house
 * does not argue its list (a subscriber who disagrees appeals).
 */
export const creditsPolicy: PolicyKind<CreditsParams, PersonEntry> = {
  name: 'credits',
  description: 'Refuse les titres où une personne de la liste tient un des rôles visés.',
  scope: 'content',
  params: {
    schema: creditsParamsSchema,
    fields: [
      {
        name: 'departments',
        label: 'Départements visés',
        type: 'list',
        optional: true,
        help: 'Acting, Directing, Writing, Production, Creator ; vide = tous.',
      },
      { name: 'jobs', label: 'Postes visés', type: 'list', optional: true, help: 'Director, Producer… ; vide = tous.' },
      {
        name: 'maxBillingOrder',
        label: 'Rang d’affiche maximal (interprètes)',
        type: 'number',
        optional: true,
        help: '0 = tête d’affiche ; vide = tous.',
      },
      {
        name: 'minEpisodes',
        label: 'Épisodes minimum (séries)',
        type: 'number',
        optional: true,
        help: 'Ignore les invités ; vide = tous.',
      },
      {
        name: 'voices',
        label: 'Rôles de voix (interprètes)',
        type: 'choice',
        options: [
          { value: 'count', label: 'Comptent' },
          { value: 'ignore', label: 'Ignorés' },
        ],
        help: 'Voix originale ou doublage : la source ne les distingue pas.',
      },
      MESSAGE_FIELD,
    ],
  },
  entries: {
    key: 'person',
    schema: personEntrySchema,
    fields: [],
  },
  evaluate(subject, { params, entries }) {
    const credits = subject.facts?.credits;
    if (!credits) {
      return null;
    }
    const counted = credits.filter((credit) => counts(credit, params));
    return entries.flatMap((person) => {
      const theirs = counted.filter((credit) => credit.person.ref === person.ref);
      return theirs.length > 0 ? [matchOf(person, theirs, params.message)] : [];
    });
  },
};
