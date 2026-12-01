'use client';

import { ChevronDown } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import styles from './SettingsDetailSection.module.css';

export function SettingsDetailSection({ children, className = '', description, heading, meta, disclosure }: {
  children: ReactNode;
  className?: string;
  description?: ReactNode;
  heading?: ReactNode;
  meta?: ReactNode;
  disclosure?: { expanded: boolean; toggle: () => void };
}) {
  const contentId = useId();
  return (
    <section className={`${styles.section} ${className}`}>
      {heading ? (
        <header className={styles.header}>
          {disclosure ? (
            <button
              aria-controls={contentId}
              aria-expanded={disclosure.expanded}
              className={styles.disclosure}
              data-slot="button"
              onClick={disclosure.toggle}
              type="button"
            >
              <ChevronDown aria-hidden="true" size={16} />
              <span className={styles.heading}>{heading}</span>
              {meta ? <small>{meta}</small> : null}
            </button>
          ) : (
            <><h3 className={styles.heading}>{heading}</h3>{meta ? <small>{meta}</small> : null}</>
          )}
          {description ? <p>{description}</p> : null}
        </header>
      ) : null}
      <div className={styles.fields} hidden={disclosure?.expanded === false} id={contentId}>{children}</div>
    </section>
  );
}

export function SettingsFieldRow({
  settingKey,
  control,
  title,
  description,
  badge,
  note,
  highlighted,
  children,
}: {
  settingKey?: string;
  control?: string;
  title: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  note?: ReactNode;
  highlighted?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={styles.field}
      data-control={control}
      data-highlighted={highlighted || undefined}
      data-setting-key={settingKey}
      tabIndex={settingKey ? -1 : undefined}
    >
      <div className={styles.copy}>
        <div className={styles.name}><strong>{title}</strong>{badge}</div>
        {description ? <div className={styles.description}>{description}</div> : null}
        {note}
      </div>
      <div className={styles.control}>{children}</div>
    </div>
  );
}
