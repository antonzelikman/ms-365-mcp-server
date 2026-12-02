import { afterAll, describe, expect, it } from 'vitest';
import { lintCustomerMail, verdictFor, type LintArgs } from '../src/customer-mail/lint.js';
import { loadPack } from '../src/customer-mail/data.js';
import { CUSTOMER, MAILBOX, makePack, removePacks } from './helpers/fake-pack.js';

const loaded = loadPack(makePack());
if (!('pack' in loaded)) throw new Error(loaded.problems.join(' '));
const { rules } = loaded.pack;
afterAll(removePacks);

const NOW = new Date('2026-12-02T09:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

type Overrides = Partial<Omit<LintArgs, 'parts' | 'conversation'>> & {
  parts?: Partial<LintArgs['parts']>;
  conversation?: Partial<LintArgs['conversation']>;
};

function run(overrides: Overrides = {}) {
  const { parts, conversation, ...rest } = overrides;
  return lintCustomerMail({
    kind: 'status',
    language: 'sv',
    subject: 'Order 100',
    newFact: true,
    newFactNote: 'Leverantören har bekräftat artikeln',
    promise: undefined,
    now: NOW,
    rules,
    ...rest,
    parts: {
      greeting: 'Hej,',
      answer: 'Beställningen är registrerad.',
      facts: [],
      next_step: '',
      closing: 'Vänliga hälsningar',
      ...parts,
    },
    conversation: { sent: [], customer: [], ...conversation },
  });
}

const codes = (overrides: Overrides = {}) => run(overrides).map((f) => f.code);
const answer = (text: string, language: LintArgs['language'] = 'sv', extra: Overrides = {}) =>
  codes({ language, parts: { answer: text }, ...extra });

const promise = { what: 'Besked om leveransen', due_date: '2026-12-03', owner: 'Anna' };

describe('baseline', () => {
  it('passes a plain, factual mail', () => {
    expect(run()).toEqual([]);
  });
});

describe('CLOCK_PROMISE', () => {
  it('stops a clock time even when a dated promise is given', () => {
    const found = run({
      language: 'no',
      parts: { greeting: 'Hei,', answer: 'Dere får svar i morgen kl. 15.' },
      promise,
    });
    expect(found.map((f) => f.code)).toContain('CLOCK_PROMISE');
    expect(found.find((f) => f.code === 'CLOCK_PROMISE')?.evidence).toMatch(/kl\. 15/);
  });

  it.each([
    ['sv', 'Vi återkommer i morgon.'],
    ['sv', 'Ni får besked senast fredag.'],
    ['no', 'Dere får svar senest i morgen.'],
    ['no', 'Vi sender sporing innen 14. januar.'],
    ['da', 'Vi vender tilbage inden fredag.'],
    ['fi', 'Palaamme asiaan huomenna.'],
    ['fi', 'Saatte vastauksen perjantaihin mennessä.'],
    ['en', 'We will get back to you by tomorrow.'],
    ['en', 'The goods will be shipped next week.'],
    ['sv', 'Vi skickar paketet den 5 december.'],
    ['en', 'You will have an answer within 2 working days.'],
    ['da', 'Vi vender tilbage inden for 2 dage.'],
    ['no', 'Dere får svar i løpet av dagen.'],
    ['no', 'Vi gir beskjed innen utgangen av uken.'],
    ['sv', 'Ni får besked innan veckan är slut.'],
    ['fi', 'Palaamme asiaan päivän aikana.'],
  ] as const)('stops a day commitment without a promise (%s: %s)', (language, text) => {
    expect(answer(text, language)).toContain('CLOCK_PROMISE');
  });

  it.each([
    ['sv', 'Vi återkommer i morgon.'],
    ['no', 'Dere får svar senest i morgen.'],
    ['en', 'We will get back to you by tomorrow.'],
  ] as const)('allows a day commitment with a dated, owned promise (%s)', (language, text) => {
    expect(answer(text, language, { promise })).not.toContain('CLOCK_PROMISE');
  });

  it.each([
    ['sv', 'Vi ringer kl 14.'],
    ['sv', 'Mötet blir 14:30.'],
    ['en', 'Someone will call you at 3 pm.'],
    ['en', 'You will hear from us within 24 hours.'],
    ['fi', 'Saatte vastauksen klo 12.'],
    ['sv', 'Vi återkommer i eftermiddag.'],
  ] as const)('never allows a time of day (%s: %s)', (language, text) => {
    expect(answer(text, language, { promise })).toContain('CLOCK_PROMISE');
  });

  it.each([
    ['sv', 'Beställningen registrerades 2 december.'],
    ['sv', 'Vi bekräftar er order från 2 december.'],
    ['sv', 'Vi har skickat ordern i dag.'],
    ['en', 'The parcel left on Monday.'],
    ['en', 'The set contains 1.5 ml syringes that we will send together.'],
    ['no', 'Vi sender fakturaen for bestillingen fra 2. desember.'],
  ] as const)('leaves facts alone (%s: %s)', (language, text) => {
    expect(answer(text, language)).not.toContain('CLOCK_PROMISE');
  });

  it('looks at every part, not only the answer', () => {
    expect(codes({ parts: { next_step: 'Vi återkommer i morgon.' } })).toContain('CLOCK_PROMISE');
    expect(codes({ parts: { facts: ['Spårning skickas senast fredag'] } })).toContain(
      'CLOCK_PROMISE'
    );
  });
});

describe('PROMISE_INVALID', () => {
  it.each([
    [{ ...promise, due_date: '2026-12-03 12:00' }],
    [{ ...promise, due_date: 'tomorrow' }],
    [{ ...promise, due_date: '2026-02-30' }],
    [{ ...promise, due_date: '2026-12-01' }],
    [{ ...promise, owner: 'ops' }],
    [{ ...promise, owner: 'Acme team' }],
    [{ ...promise, owner: MAILBOX }],
    [{ ...promise, owner: '' }],
    [{ ...promise, what: ' ' }],
  ])('rejects %j', (bad) => {
    expect(codes({ promise: bad })).toContain('PROMISE_INVALID');
  });

  it('accepts a date today or later with a person as owner', () => {
    expect(codes({ promise: { ...promise, due_date: '2026-12-02', owner: 'Anna Berg' } })).toEqual(
      []
    );
  });

  it('does not let an invalid promise unlock a commitment', () => {
    const found = answer('Vi återkommer i morgon.', 'sv', { promise: { ...promise, owner: 'vi' } });
    expect(found).toEqual(expect.arrayContaining(['PROMISE_INVALID', 'CLOCK_PROMISE']));
  });
});

describe('INTERNAL_DISCLOSURE', () => {
  it.each([
    ['no', 'Vår logistikkpartner leter fortsatt.'],
    ['no', 'Esken står på en terminal.'],
    ['no', 'Lageret har ikke svart.'],
    ['sv', 'Lagret har inte svarat.'],
    ['sv', 'Vårt lager är sent ute.'],
    ['sv', 'Ordern syns inte i WHSYS.'],
    ['sv', 'AcmeBooks visar fel saldo.'],
    ['sv', 'Enligt Stockflow är den klar.'],
    ['sv', 'Tell the backoffice: saldot stämmer inte.'],
    ['da', 'Vores logistikpartner er forsinket.'],
    ['fi', 'Logistiikkakumppanimme on myöhässä.'],
    ['fi', 'Se ei näy järjestelmässämme.'],
    ['fi', 'Varasto etsii sitä.'],
    ['en', 'Our warehouse is behind.'],
    ['en', 'It does not show in their system.'],
  ] as const)('stops a listed term (%s: %s)', (language, text) => {
    expect(answer(text, language)).toContain('INTERNAL_DISCLOSURE');
  });

  it.each([
    ['sv', 'Produkten finns i lager.'],
    ['no', 'Varen er ikke på lager.'],
    ['no', 'Opplysningene er lagret.'],
    ['sv', 'Acme-systemet levereras komplett.'],
    ['en', 'We have an ongoing stockflow review.'],
    ['en', 'The pump system includes two handpieces.'],
    ['fi', 'Tuote on varastossa.'],
  ] as const)('leaves ordinary product talk alone (%s: %s)', (language, text) => {
    expect(answer(text, language)).not.toContain('INTERNAL_DISCLOSURE');
  });

  it('checks the subject and the facts too', () => {
    expect(codes({ subject: 'Order 100: fel i AcmeBooks' })).toContain('INTERNAL_DISCLOSURE');
    expect(codes({ parts: { facts: ['Paketet står på terminalen'] } })).toContain(
      'INTERNAL_DISCLOSURE'
    );
  });
});

describe('REPEATED_APOLOGY', () => {
  const earlier = [{ sentAt: hoursAgo(48), subject: 'Order 100', text: 'Vi beklager ventetiden.' }];

  it('stops a second apology in the thread', () => {
    expect(answer('Beklager at det tar tid.', 'no', { conversation: { sent: earlier } })).toContain(
      'REPEATED_APOLOGY'
    );
  });

  it('stops two apologies in one mail', () => {
    expect(answer('Förlåt dröjsmålet. Vi ber om ursäkt.')).toContain('REPEATED_APOLOGY');
    expect(answer('Sorry for the wait. We apologise.', 'en')).toContain('REPEATED_APOLOGY');
    expect(answer('Pahoittelen viivettä. Anteeksi.', 'fi')).toContain('REPEATED_APOLOGY');
  });

  it('allows one apology in a thread without any', () => {
    expect(answer('Förlåt dröjsmålet.')).not.toContain('REPEATED_APOLOGY');
  });

  it('allows a mail without apology after earlier ones', () => {
    const sent = [...earlier, { ...earlier[0], text: 'Beklager igjen.' }];
    expect(answer('Pakken er funnet.', 'no', { conversation: { sent } })).not.toContain(
      'REPEATED_APOLOGY'
    );
  });
});

describe('NO_NEWS_REPEAT and NEW_FACT_UNSTATED', () => {
  const sentAt = (hours: number) => ({
    sent: [{ sentAt: hoursAgo(hours), subject: 'Order 100', text: 'Vi följer ärendet.' }],
  });

  it.each(['status', 'reminder'] as const)('stops a %s without news within 24 h', (kind) => {
    const found = run({ kind, newFact: false, newFactNote: '', conversation: sentAt(5) });
    const finding = found.find((f) => f.code === 'NO_NEWS_REPEAT');
    expect(finding?.needs).toBe('human');
    expect(verdictFor(found)).toBe('ESCALATE');
  });

  it('allows it after 24 h', () => {
    expect(codes({ newFact: false, newFactNote: '', conversation: sentAt(30) })).toEqual([]);
  });

  it('allows it with a stated new fact', () => {
    expect(codes({ conversation: sentAt(1) })).toEqual([]);
  });

  it('does not apply to answers or confirmations', () => {
    expect(
      codes({ kind: 'answer', newFact: false, newFactNote: '', conversation: sentAt(1) })
    ).not.toContain('NO_NEWS_REPEAT');
  });

  it('requires the line that says what is new', () => {
    expect(codes({ newFact: true, newFactNote: '  ' })).toContain('NEW_FACT_UNSTATED');
  });
});

describe('NO_ANSWER_FIRST', () => {
  const customer = [
    {
      from: { address: CUSTOMER, name: 'Test Kund' },
      receivedAt: hoursAgo(2),
      subject: 'Order 100',
      text: 'Hei,\n\nHvor er pakken nå?\n\nMed vennlig hilsen\nTest',
    },
  ];

  it('escalates an answer kind with nothing to answer', () => {
    const found = run({
      kind: 'answer',
      language: 'no',
      parts: { greeting: 'Hei,', answer: '' },
      conversation: { customer },
    });
    const finding = found.find((f) => f.code === 'NO_ANSWER_FIRST');
    expect(finding?.needs).toBe('human');
    expect(finding?.message).toContain('Hvor er pakken nå?');
    expect(verdictFor(found)).toBe('ESCALATE');
  });

  it('asks for a rewrite when the answer opens with an apology', () => {
    const found = run({
      kind: 'answer',
      language: 'no',
      parts: { greeting: 'Hei,', answer: 'Vi beklager, men vi vet ikke.' },
      conversation: { customer },
    });
    expect(found.find((f) => f.code === 'NO_ANSWER_FIRST')?.needs).toBe('rewrite');
    expect(verdictFor(found)).toBe('REWRITE');
  });

  it('accepts an answer that leads with the answer', () => {
    expect(
      codes({
        kind: 'answer',
        language: 'no',
        parts: { greeting: 'Hei,', answer: 'Pakken er hentet av transportøren.' },
        conversation: { customer },
      })
    ).toEqual([]);
  });
});

describe('LANGUAGE_MISMATCH', () => {
  const from = { address: CUSTOMER, name: 'Test Kund' };
  const wrote = (text: string) => ({
    customer: [{ from, receivedAt: hoursAgo(2), subject: 'x', text }],
  });
  const danish =
    'Hej,\n\nHvad sker der med vores ordre? Vi har ikke modtaget noget endnu og vil gerne vide, hvornår den kommer.\n\nVenlig hilsen\nMette';
  const norwegian =
    'Hei,\n\nHva skjer med bestillingen vår? Vi har ikke fått noe ennå og vil gjerne vite når den kommer.\n\nMed vennlig hilsen\nKari';
  const swedish =
    'Hej,\n\nVad händer med vår beställning? Vi har inte fått något ännu och vill gärna veta när den kommer.\n\nMed vänliga hälsningar\nEva';
  const finnish =
    'Hei,\n\nMissä tilauksemme on? Emme ole vielä saaneet mitään ja haluaisimme tietää, milloin se tulee.\n\nYstävällisin terveisin\nPäivi';
  const english =
    'Hello,\n\nWhat is happening with our order? We have not received anything yet and would like to know when it will arrive.\n\nKind regards\nSam';

  it.each([
    ['da', danish],
    ['no', norwegian],
    ['sv', swedish],
    ['fi', finnish],
    ['en', english],
  ] as const)('accepts the customer language %s and rejects another', (language, text) => {
    const wrong = language === 'en' ? 'sv' : 'en';
    expect(codes({ language, conversation: wrote(text) })).not.toContain('LANGUAGE_MISMATCH');
    expect(codes({ language: wrong, conversation: wrote(text) })).toContain('LANGUAGE_MISMATCH');
  });

  it('tells Danish, Norwegian and Swedish apart', () => {
    expect(codes({ language: 'sv', conversation: wrote(danish) })).toContain('LANGUAGE_MISMATCH');
    expect(codes({ language: 'da', conversation: wrote(norwegian) })).toContain(
      'LANGUAGE_MISMATCH'
    );
    expect(codes({ language: 'no', conversation: wrote(swedish) })).toContain('LANGUAGE_MISMATCH');
  });

  it('stays quiet when the customer wrote too little to tell', () => {
    expect(codes({ language: 'sv', conversation: wrote('Ok.') })).toEqual([]);
  });

  it('is not misled by an English confidentiality footer', () => {
    const footer =
      '\n\nThis e-mail and any attachments are confidential and intended for the named recipient. If you are not the recipient please delete it and notify the sender of the error.';
    expect(codes({ language: 'sv', conversation: wrote(swedish + footer) })).toEqual([]);
  });
});

describe('text that must never reach a customer', () => {
  it('rejects HTML in the parts', () => {
    expect(codes({ parts: { answer: '<b>Klart</b>' } })).toContain('HTML_IN_PARTS');
    expect(codes({ parts: { answer: 'Rad ett<br/>rad två' } })).toContain('HTML_IN_PARTS');
  });

  it('allows an address in angle brackets', () => {
    expect(codes({ parts: { answer: 'Skriv till <customer@client.test>.' } })).toEqual([]);
  });

  it.each(['SIGNATURE_PLACEHOLDER', '{{tracking}}', '[signatur]'])(
    'rejects the placeholder %s',
    (token) => {
      expect(codes({ parts: { next_step: token } })).toContain('PLACEHOLDER_TEXT');
    }
  );

  it('rejects a typed sign-off that the signature already carries', () => {
    expect(codes({ parts: { closing: 'Hälsningar\nAcme' } })).toContain('SIGNATURE_IN_PARTS');
    expect(codes({ parts: { next_step: `${MAILBOX} | acme.example` } })).toContain(
      'SIGNATURE_IN_PARTS'
    );
  });

  it('escalates a mail with nothing in it', () => {
    const found = run({ parts: { answer: '', facts: [] } });
    expect(found.find((f) => f.code === 'EMPTY_MAIL')?.needs).toBe('human');
  });
});

describe('ALREADY_SENT', () => {
  const sent = [
    {
      sentAt: hoursAgo(48),
      subject: 'Order 100',
      text: 'Hej,\n\nBeställningen är registrerad.\n\nVänliga hälsningar\n\nAcme Order Desk',
    },
  ];

  it('lets a reminder repeat its wording after a day', () => {
    expect(codes({ kind: 'reminder', conversation: { sent } })).toEqual([]);
    const justNow = [{ ...sent[0], sentAt: hoursAgo(3) }];
    expect(codes({ kind: 'reminder', conversation: { sent: justNow } })).toContain('ALREADY_SENT');
  });

  it('recognises the same message already sent in the thread', () => {
    const found = run({ conversation: { sent } });
    expect(found.map((f) => f.code)).toEqual(['ALREADY_SENT']);
    expect(verdictFor(found)).toBe('ALREADY_SENT');
  });
});

describe('verdictFor', () => {
  it('is OK without findings and ignores warnings', () => {
    expect(verdictFor([])).toBe('OK');
    expect(verdictFor([{ code: 'X', severity: 'WARNING', needs: 'rewrite', message: '' }])).toBe(
      'OK'
    );
  });

  it('lets a human case win over a rewrite', () => {
    expect(
      verdictFor([
        { code: 'A', severity: 'ERROR', needs: 'rewrite', message: '' },
        { code: 'B', severity: 'ERROR', needs: 'human', message: '' },
      ])
    ).toBe('ESCALATE');
  });
});

describe('promises worded other ways', () => {
  it.each([
    ['sv', 'Vi ringer dig i morgon.'],
    ['sv', 'Vi kommer att skicka paketet på fredag.'],
    ['sv', 'Ni får leveransen på fredag.'],
    ['sv', 'Paketet kommer på torsdag.'],
    ['sv', 'Leveransen sker i morgon.'],
    ['sv', 'Vi återkommer efter helgen.'],
    ['sv', 'Vi återkommer under morgondagen.'],
    ['no', 'Vi skal sende pakken i morgen.'],
    ['no', 'Dere får pakken i morgen.'],
    ['no', 'Pakken kommer på fredag.'],
    ['da', 'I modtager pakken i morgen.'],
    ['da', 'Pakken bliver afsendt på fredag.'],
    ['fi', 'Paketti saapuu huomenna.'],
    ['fi', 'Toimitus tapahtuu perjantaina.'],
    ['fi', 'Soitamme teille huomenna.'],
    ['en', 'We’ll ship it tomorrow.'],
    ['en', "We'll send the tracking number on Friday."],
    ['en', 'You will receive it on Monday.'],
    ['en', 'Delivery is expected tomorrow.'],
    ['en', 'We are shipping it tomorrow.'],
    ['en', 'It ships by the end of this week.'],
    ['en', 'We will send it by the 5th.'],
  ] as const)('stops %s: %s', (language, text) => {
    expect(answer(text, language)).toContain('CLOCK_PROMISE');
  });

  it.each([
    ['sv', 'Transportören kommer före 12.'],
    ['sv', 'Leveransen kommer före lunch.'],
    ['sv', 'Vi hörs i eftermiddag.'],
    ['en', 'The courier arrives between 8 and 12.'],
    ['sv', 'Vi ringer 14.00.'],
  ] as const)('never allows the time in %s: %s', (language, text) => {
    expect(answer(text, language, { promise })).toContain('CLOCK_PROMISE');
  });

  it.each([
    ['sv', 'Faktura med 30 dagars betalningstid, förfaller inom 30 dagar.'],
    ['en', 'Payment is due within 30 days.'],
    ['no', 'Reklamasjon må meldes innen 7 dager.'],
    ['da', 'Betalingsfristen er inden for 8 dage.'],
    ['fi', 'Maksu 14 päivän kuluessa.'],
    ['fi', 'Emme ole saaneet vastausta tähän mennessä.'],
    ['en', 'Please confirm the delivery address by Friday.'],
    ['sv', 'Vänligen bekräfta leveransadressen senast fredag.'],
    ['no', 'Kan dere bekrefte adressen innen fredag?'],
    ['en', 'The battery charges fully in 2 hours.'],
    ['fi', 'Hoito kestää noin 1 tunnin.'],
    ['sv', 'Blanda i förhållandet 1:10.'],
    ['en', 'The solution holds adrenaline 1:50 000.'],
    ['sv', 'Suturen är 3/0.'],
    ['en', 'This is the invoice for the order you placed on 1 December.'],
    ['sv', 'Det gäller kanylerna ni fick i måndags.'],
    ['no', 'Det gjelder tuppene dere mottok 28. november.'],
    ['sv', 'Fakturan förfaller 2026-12-30.'],
  ] as const)('leaves %s alone: %s', (language, text) => {
    expect(answer(text, language)).not.toContain('CLOCK_PROMISE');
  });

  it.each([
    ['Vi återkommer i morgon.', '2027-03-01'],
    ['Vi återkommer i dag.', '2026-12-03'],
    ['Vi återkommer på fredag.', '2026-12-07'],
  ])('refuses a promise dated after the day the text names: %s', (text, due_date) => {
    expect(answer(text, 'sv', { promise: { ...promise, due_date } })).toContain('PROMISE_INVALID');
  });

  it.each([
    ['Vi återkommer i morgon.', '2026-12-03'],
    ['Vi återkommer på fredag.', '2026-12-04'],
    ['Vi återkommer nästa vecka.', '2026-12-11'],
  ])('accepts a promise dated within the day the text names: %s', (text, due_date) => {
    expect(answer(text, 'sv', { promise: { ...promise, due_date } })).toEqual([]);
  });

  it.each(['Kundtjänst', 'Kundtjänsten', 'COO', 'VD', 'Logistik', 'Säljaren'])(
    'does not take %s for a person',
    (owner) => {
      expect(codes({ promise: { ...promise, owner } })).toContain('PROMISE_INVALID');
    }
  );
});

describe('apologies worded other ways', () => {
  it.each([
    ['sv', 'Vi är ledsna för väntan. Vi beklagar.'],
    ['no', 'Vi er lei oss for dette. Beklager.'],
    ['da', 'Vi er kede af det. Beklager.'],
  ] as const)('counts two in %s', (language, text) => {
    expect(answer(text, language)).toContain('REPEATED_APOLOGY');
  });

  it('does not read "unfortunately" as an apology', () => {
    const found = answer('Beklageligvis er varen forsinket. Beklager.', 'no', { kind: 'answer' });
    expect(found).not.toContain('REPEATED_APOLOGY');
    expect(answer('Beklageligvis er varen forsinket.', 'no', { kind: 'answer' })).toEqual([]);
  });
});

describe('the language of our own text', () => {
  const english =
    'The carrier has collected the parcel and you will have the number with our next mail.';
  const swedish =
    'Vi har inte fått något svar ännu och vill gärna veta när paketet kommer. Lagret letar.';

  it('stops a mail written in another language than declared', () => {
    expect(answer(english, 'sv')).toContain('LANGUAGE_MISMATCH');
  });

  it('applies the word list of the language it is really written in', () => {
    expect(answer(swedish, 'en')).toEqual(
      expect.arrayContaining(['LANGUAGE_MISMATCH', 'INTERNAL_DISCLOSURE'])
    );
  });

  it('judges a customer by what stands above their sign-off', () => {
    const text =
      'Hej,\n\nNär kommer vår order, vet ni det?\n\nMed vänliga hälsningar\nEva\nThe Skin Clinic, we are here when you need us and your skin is our passion';
    const from = { address: CUSTOMER };
    expect(
      codes({ conversation: { customer: [{ from, receivedAt: hoursAgo(1), subject: 'x', text }] } })
    ).toEqual([]);
  });
});

describe('product words that only look like trouble', () => {
  it.each(['Erbjudandet gäller så länge lager räcker.', 'Den ligger på eget lager.'])(
    'leaves "%s" alone',
    (text) => {
      expect(answer(text)).not.toContain('INTERNAL_DISCLOSURE');
    }
  );
});

describe('sending the same thing twice', () => {
  const sent = (text: string) => ({ sent: [{ sentAt: hoursAgo(30), subject: 'x', text }] });

  it('does not take an opposite statement for the same one', () => {
    expect(
      answer('Ordern har skickats.', 'sv', {
        conversation: sent('Hej,\nVi vet ännu inte om ordern har skickats.\nHälsningar'),
      })
    ).not.toContain('ALREADY_SENT');
  });

  it('recognises a very short answer', () => {
    expect(
      answer('Ja, det går.', 'sv', { conversation: sent('Hej,\n\nJa, det går.\n\nHälsningar') })
    ).toContain('ALREADY_SENT');
  });

  it('says it has already gone rather than asking a person for news', () => {
    const found = run({
      newFact: false,
      conversation: {
        sent: [{ sentAt: hoursAgo(1), subject: 'x', text: 'Hej,\nBeställningen är registrerad.' }],
      },
    });
    expect(verdictFor(found)).toBe('ALREADY_SENT');
  });

  it('stops when an unsent draft already holds the text', () => {
    const found = run({
      conversation: {
        unsent: [
          { sentAt: hoursAgo(1), subject: 'x', text: 'Hej,\nBeställningen är registrerad.' },
        ],
      },
    });
    expect(found.find((f) => f.code === 'UNSENT_COPY')?.needs).toBe('human');
  });
});
