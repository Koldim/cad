/** Subtle blue/cyan motion backdrop for auth + admin shells. */
export function TechBackground() {
  return (
    <div className="tech-bg" aria-hidden="true">
      <div className="tech-bg-blob tech-bg-blob-a" />
      <div className="tech-bg-blob tech-bg-blob-b" />
      <div className="tech-bg-blob tech-bg-blob-c" />
      <div className="tech-bg-grid" />
    </div>
  );
}
