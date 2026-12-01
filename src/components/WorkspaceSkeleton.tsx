import styles from './WorkspaceSkeleton.module.css';

export function SkeletonBlock({ width, height }: { width?: number | string; height?: number | string }) {
  return <span aria-hidden="true" className={styles.block} style={{ inlineSize: width, blockSize: height }} />;
}

export function WorkspaceArchiveSkeleton({ label }: { label: string }) {
  return (
    <div className={styles.archive} role="status">
      <span className="sr-only">{label}</span>
      {[70, 87, 58, 76, 64].map(width => (
        <div aria-hidden="true" className={styles.archiveRow} key={width}>
          <SkeletonBlock height={12} width={`${width}%`} />
          <SkeletonBlock height={9} width={27} />
        </div>
      ))}
    </div>
  );
}
