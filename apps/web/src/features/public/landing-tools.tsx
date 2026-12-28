'use client';

import { Check, Copy } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useState } from 'react';
import { formatEstimate, monthlyEstimate, type EstimateInput } from './estimate';
import styles from './landing.module.css';

const traffic = {
  weighted: [50, 30, 20],
  balanced: [34, 33, 33],
  dedicated: [100, 0, 0],
} as const;

type Policy = keyof typeof traffic;

export function RoutePreview() {
  const t = useTranslations('home');
  const locale = useLocale();
  const [policy, setPolicy] = useState<Policy>('weighted');
  const values = traffic[policy];

  return (
    <section className={styles.preview} aria-labelledby="routing-label">
      <h2 id="routing-label">{t('routing')}</h2>
      <p>{t('routingTip')}</p>
      <div className={styles.graph} dir="ltr">
        <svg viewBox="0 0 468 212" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <pattern id="mesh" width="14" height="14" patternUnits="userSpaceOnUse">
              <circle cx="4" cy="4" r="1" fill="#a6e6dd" opacity=".17" />
            </pattern>
          </defs>
          <rect width="468" height="212" fill="url(#mesh)" />
          {Array.from({ length: 17 }, (_, i) => (
            <path
              key={i}
              d={`M-12 ${18 + i * 11} C75 ${18 + i * 11}, 40 ${106 + (i - 8) * 2}, 159 ${106 + (i - 8) * 2}`}
              fill="none"
              stroke="#84e8d9"
              strokeWidth="1.5"
              opacity={0.36 + (8 - Math.abs(8 - i)) * 0.07}
            />
          ))}
          {values.map((n, i) => (
            <path
              key={i}
              d={`M187 106 C290 106, 251 ${36 + i * 70}, 390 ${36 + i * 70}`}
              fill="none"
              stroke={n ? ['#87efcf', '#80ceff', '#c9baff'][i] : '#638286'}
              strokeWidth={n ? 1.5 + n / 8 : 1}
              strokeDasharray={n ? undefined : '4 4'}
            />
          ))}
        </svg>
        <div className={styles.hub}>MuxAI</div>
        <div className={styles.nodes} aria-live="polite">
          {values.map((n, i) => (
            <div key={i} className={styles.node}>
              <span>
                <span className="sr-only">{t('destination')} </span>
                {'ABC'[i]}
              </span>
              <strong>{new Intl.NumberFormat(locale).format(n)}</strong>
            </div>
          ))}
        </div>
      </div>
      <div role="group" aria-label={t('policy')} className={styles.policies}>
        {(['balanced', 'weighted', 'dedicated'] as const).map((id) => (
          <button type="button" key={id} aria-pressed={id === policy} onClick={() => setPolicy(id)}>
            {t(`policies.${id}`)}
          </button>
        ))}
      </div>
      <p aria-live="polite" className={styles.caption}>
        {t(`details.${policy}`)}
      </p>
    </section>
  );
}

const samples = {
  Python: `import os
from openai import OpenAI

client = OpenAI(
    base_url=os.environ["MUXAI_API_URL"] + "/v1",
    api_key=os.environ["MUXAI_API_KEY"],
)
reply = client.chat.completions.create(
    model="muxai-demo-small",
    messages=[{"role": "user", "content": "Hi"}],
    max_tokens=50,
)
print(reply.choices[0].message.content)`,
  JavaScript: `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: process.env.MUXAI_API_URL + "/v1",
  apiKey: process.env.MUXAI_API_KEY,
});
const reply = await client.chat.completions.create({
  model: "muxai-demo-small",
  messages: [{ role: "user", content: "Hi" }],
  max_tokens: 50,
});
console.log(reply.choices[0].message.content);`,
  cURL: `curl "$MUXAI_API_URL/v1/chat/completions" \\
  -H "Authorization: Bearer $MUXAI_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "muxai-demo-small",
    "messages": [
      {"role": "user", "content": "Hi"}
    ],
    "max_tokens": 50
  }'`,
} as const;

export function CodeSample() {
  const t = useTranslations('home');
  const [language, setLanguage] = useState<keyof typeof samples>('Python');
  const [state, setState] = useState<'copy' | 'copied' | 'copyError'>('copy');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(samples[language]);
      setState('copied');
    } catch {
      setState('copyError');
    }
  };
  return (
    <div className={styles.code}>
      <div className={styles.toolbar}>
        <div dir="ltr" role="group" aria-label={t('language')}>
          {(['Python', 'JavaScript', 'cURL'] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={key === language}
              onClick={() => {
                setLanguage(key);
                setState('copy');
              }}
            >
              {key}
            </button>
          ))}
        </div>
        <button type="button" onClick={copy} aria-label={t('copy')} title={t('copy')}>
          {state === 'copied' ? <Check size={17} aria-hidden /> : <Copy size={17} aria-hidden />}
          <span className="hidden sm:inline">{t(state === 'copied' ? 'copied' : 'copy')}</span>
        </button>
      </div>
      <pre dir="ltr" tabIndex={0}>
        <code>{samples[language]}</code>
      </pre>
      <div role="status" className={state === 'copyError' ? 'px-4 pb-4' : 'sr-only'}>
        {state === 'copy' ? '' : t(state)}
      </div>
    </div>
  );
}

const defaults: EstimateInput = {
  requests: '10000',
  input: '1200',
  output: '400',
  inputPrice: '1.50',
  outputPrice: '4.00',
};

export function Estimate() {
  const t = useTranslations('home');
  const locale = useLocale();
  const [fields, setFields] = useState(defaults);
  const cents = monthlyEstimate(fields);
  return (
    <div className={styles.estimate}>
      {(['requests', 'input', 'output', 'inputPrice', 'outputPrice'] as const).map((id) => (
        <label key={id}>
          <span>{t(`fields.${id}`)}</span>
          <input
            dir="ltr"
            inputMode={id.endsWith('Price') ? 'decimal' : 'numeric'}
            value={fields[id]}
            maxLength={16}
            onChange={(event) => setFields({ ...fields, [id]: event.target.value })}
          />
        </label>
      ))}
      <output aria-live="polite">
        {cents === null ? (
          <span>{t('invalid')}</span>
        ) : (
          <>
            <span>{t('monthly')}</span>
            <strong dir="ltr">{formatEstimate(cents, locale)}</strong>
          </>
        )}
      </output>
    </div>
  );
}
