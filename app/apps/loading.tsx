import styles from "@/components/marketing.module.css";

export default function LoadingApps() {
  return (
    <div className={styles.page} data-marketing-page>
      <p role="status" className={`${styles.sectionContent} ${styles.muted} text-sm`}>Loading apps…</p>
    </div>
  );
}
