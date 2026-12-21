import type { FieldValue, FormField } from '@pdf-tools/core';
import '../FillForm.css';

export type Editable = Exclude<FormField, { type: 'unsupported' }>;

export const isEditable = <F extends FormField>(f: F): f is F & Editable =>
  f.type !== 'unsupported';

/** One form field with its name, shared by the Fill form page and the workspace panel. */
export function FieldInput({
  field,
  value,
  onChange,
}: {
  field: Editable;
  value: FieldValue;
  onChange: (v: FieldValue) => void;
}) {
  const id = `field-${field.name}`;
  const label = <span>{field.name}</span>;
  switch (field.type) {
    case 'checkbox':
      return (
        <label className="check field-wide" htmlFor={id}>
          <input
            id={id}
            type="checkbox"
            checked={value === true}
            disabled={field.readOnly}
            onChange={(e) => onChange(e.target.checked)}
          />
          {label}
        </label>
      );
    case 'radio':
      return (
        <fieldset className="field field-wide radio-row">
          <legend>{field.name}</legend>
          {field.options.map((o) => (
            <label key={o} className="check">
              <input
                type="radio"
                name={id}
                value={o}
                checked={value === o}
                disabled={field.readOnly}
                onChange={() => onChange(o)}
              />
              <span>{o}</span>
            </label>
          ))}
        </fieldset>
      );
    case 'dropdown':
      return (
        <label className="field" htmlFor={id}>
          {label}
          <select
            id={id}
            value={value as string}
            disabled={field.readOnly}
            onChange={(e) => onChange(e.target.value)}
          >
            <option value="">(none)</option>
            {field.options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </label>
      );
    case 'list':
      return (
        <label className="field" htmlFor={id}>
          {label}
          <select
            id={id}
            multiple
            value={value as string[]}
            disabled={field.readOnly}
            onChange={(e) => onChange([...e.target.selectedOptions].map((o) => o.value))}
          >
            {field.options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </label>
      );
    case 'text':
      return (
        <label className={`field${field.multiline ? ' field-wide' : ''}`} htmlFor={id}>
          {label}
          {field.multiline ? (
            <textarea
              id={id}
              rows={4}
              value={value as string}
              maxLength={field.maxLength}
              readOnly={field.readOnly}
              onChange={(e) => onChange(e.target.value)}
            />
          ) : (
            <input
              id={id}
              type="text"
              value={value as string}
              maxLength={field.maxLength}
              readOnly={field.readOnly}
              onChange={(e) => onChange(e.target.value)}
            />
          )}
        </label>
      );
  }
}
