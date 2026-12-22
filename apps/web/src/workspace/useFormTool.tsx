import {
  toOpError,
  type FieldPlace,
  type FieldValue,
  type OpError,
  type PlacedField,
} from '@pdf-tools/core';
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { FieldInput, isEditable, type Editable } from '../tools/options/field-input.tsx';
import { pool } from '../worker/pool.ts';
import type { Version } from './history.ts';

type Field = Editable & Pick<PlacedField, 'places'>;

interface Options {
  open: boolean;
  version: Version;
  name: string;
  /** The pages shown are this version's. */
  fresh: boolean;
  busy: boolean;
  apply: (
    values: Record<string, FieldValue>,
    flatten: boolean,
    summary: string,
    onDone: () => void,
  ) => void;
  applyButton: (props: { disabled: boolean; onClick: () => void }) => ReactNode;
}

const same = (a: FieldValue, b: FieldValue) => JSON.stringify(a) === JSON.stringify(b);

/** Fill form in the workspace: type into the fields on the page, or in the list beside it. */
export function useFormTool({ open, version, name, fresh, busy, apply, applyButton }: Options) {
  const [form, setForm] = useState<{
    version: Version;
    fields: Field[];
    error: OpError | null;
  } | null>(null);
  // A Map, not an object: field names come from the file and may be "__proto__" or similar.
  // Kept by name from one version to the next, so another tool's change doesn't lose answers.
  const [values, setValues] = useState<ReadonlyMap<string, FieldValue>>(new Map());
  const [flatten, setFlatten] = useState(false);
  const [focused, setFocused] = useState<string | null>(null);

  const read = form?.version === version;
  useEffect(() => {
    if (!open || read) return;
    const ctl = new AbortController();
    const bytes = version.bytes.slice().buffer;
    pool()
      .run(
        'inspectForm',
        { file: { name, bytes }, places: true },
        { transfer: [bytes], signal: ctl.signal },
      )
      .then(
        (out) => {
          if (ctl.signal.aborted) return;
          const all = out.data as PlacedField[];
          setForm({ version, fields: all.filter(isEditable) as Field[], error: null });
        },
        (err: unknown) => {
          if (!ctl.signal.aborted) setForm({ version, fields: [], error: toOpError(err) });
        },
      );
    return () => ctl.abort();
  }, [open, read, version, name]);

  const fields = form?.fields ?? [];
  const valueOf = (f: Field): FieldValue => values.get(f.name) ?? f.value;
  const answered = fields.filter((f) => !f.readOnly && !same(valueOf(f), f.value));
  const set = (f: Field, v: FieldValue) => setValues((prev) => new Map(prev).set(f.name, v));
  // Answers whose field a later change took out of the PDF, with its page. Undo brings it back.
  const stranded = read && [...values.keys()].some((name) => !fields.some((f) => f.name === name));
  const locked = busy || !read;

  /** The fields to fill in on page `index`. */
  const overlay = (index: number): ReactNode => {
    if (!open) return null;
    return fields.flatMap((f) =>
      f.readOnly
        ? []
        : f.places.flatMap((p, i) =>
            p.page === index
              ? [
                  <PageField
                    key={`${f.name}-${i}`}
                    field={f}
                    place={p}
                    value={valueOf(f)}
                    disabled={locked || !fresh}
                    current={focused === f.name}
                    onChange={(v) => set(f, v)}
                  />,
                ]
              : [],
          ),
    );
  };

  const count = answered.length;
  const summary = `Form: ${[
    count > 0 && `${count} ${count === 1 ? 'field' : 'fields'} filled`,
    flatten && 'flattened',
  ]
    .filter(Boolean)
    .join(', ')}`;

  const go = () =>
    apply(
      // From entries, so a field called "__proto__" is an ordinary key.
      Object.fromEntries(answered.map((f) => [f.name, valueOf(f)])),
      flatten,
      summary,
      () => {
        // The answers are in the document now: show them until it has been read again.
        setForm(
          (prev) =>
            prev && {
              ...prev,
              fields: flatten ? [] : prev.fields.map((f) => ({ ...f, value: valueOf(f) }) as Field),
            },
        );
        setValues(new Map());
        setFlatten(false);
      },
    );

  const panel = open && (
    <>
      {form?.error ? (
        <p className="stamp stamp-error" role="alert">
          {form.error.message}
        </p>
      ) : !form || (!read && fields.length === 0) ? (
        <p className="hint">Reading the form…</p>
      ) : fields.length === 0 ? (
        <>
          <p>This PDF has no form fields to fill in.</p>
          {stranded && (
            <>
              <p className="hint">
                The answers you typed have no field to go in: a later change took the fields out.
                Undo that change to bring them back.
              </p>
              <button
                type="button"
                className="button button-quiet"
                disabled={busy}
                onClick={() => setValues(new Map())}
              >
                Forget the answers
              </button>
            </>
          )}
        </>
      ) : (
        <>
          <p className="hint">
            <span className="ws-wide">Type into the fields on the page, or here.</span>
            <span className="ws-narrow">Fill in the fields here.</span> Apply puts the answers in
            the PDF.
          </p>
          <fieldset
            className="fields form-fields ws-fields"
            disabled={locked}
            onFocus={(e) => {
              const row = (e.target as HTMLElement).closest<HTMLElement>('[data-field]');
              const field = fields[Number(row?.dataset.field)];
              if (!field) return;
              setFocused(field.name);
              // Show where on the page this field is.
              document
                .querySelector(`[data-place="${CSS.escape(field.name)}"]`)
                ?.scrollIntoView({ block: 'nearest' });
            }}
            onBlur={() => setFocused(null)}
          >
            <legend className="visually-hidden">Form fields</legend>
            {fields.map((f, i) => (
              <div key={f.name} data-field={i}>
                <FieldInput field={f} value={valueOf(f)} onChange={(v) => set(f, v)} />
              </div>
            ))}
          </fieldset>
          <label className="check">
            <input
              type="checkbox"
              checked={flatten}
              disabled={busy}
              onChange={(e) => setFlatten(e.target.checked)}
            />
            <span>Flatten: make the answers part of the page so they can no longer be edited</span>
          </label>
          {applyButton({
            disabled: !read || !fresh || (count === 0 && !flatten),
            onClick: go,
          })}
        </>
      )}
    </>
  );

  return {
    panel,
    overlay,
    /** Answers typed but not in the document yet. */
    pending: count > 0 || stranded,
    /** Some of them have no field in this version. */
    stranded,
  };
}

/** One field on the page, over its own box. The panel has the same field with its label. */
function PageField({
  field,
  place,
  value,
  disabled,
  current,
  onChange,
}: {
  field: Editable;
  place: FieldPlace;
  value: FieldValue;
  disabled: boolean;
  current: boolean;
  onChange: (v: FieldValue) => void;
}) {
  const label = `${field.name}, on page ${place.page + 1}`;
  const style = {
    left: `${place.x * 100}%`,
    top: `${place.y * 100}%`,
    width: `${place.width * 100}%`,
    height: `${place.height * 100}%`,
    // 12 points on this page, as a share of the box's height.
    '--pt12': `${(12 / place.points) * 100}cqh`,
  } as CSSProperties;

  let input: ReactNode;
  if (field.type === 'checkbox') {
    input = (
      <input
        type="checkbox"
        aria-label={label}
        checked={value === true}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    );
  } else if (field.type === 'radio') {
    input = (
      <input
        type="radio"
        name={`page-${field.name}`}
        aria-label={`${place.option}: ${label}`}
        checked={value === place.option}
        disabled={disabled}
        onChange={() => onChange(place.option ?? '')}
      />
    );
  } else if (field.type === 'text') {
    const shared = {
      'aria-label': label,
      value: value as string,
      maxLength: field.maxLength,
      disabled,
    };
    input = field.multiline ? (
      <textarea {...shared} onChange={(e) => onChange(e.target.value)} />
    ) : (
      <input type="text" {...shared} onChange={(e) => onChange(e.target.value)} />
    );
  } else {
    const many = field.type === 'list';
    input = (
      <select
        multiple={many}
        aria-label={label}
        value={value as string | string[]}
        disabled={disabled}
        onChange={(e) =>
          onChange(many ? [...e.target.selectedOptions].map((o) => o.value) : e.target.value)
        }
      >
        {!many && <option value="">(none)</option>}
        {field.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  }
  return (
    <span
      className="ws-field"
      style={style}
      data-place={field.name}
      data-current={current || undefined}
    >
      {input}
    </span>
  );
}
