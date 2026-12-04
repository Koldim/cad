export function ConfirmArmed(props: {
  open: boolean;
  idleMin?: number;
  error?: string | null;
  onConfirm: () => void;
  onStay: () => void;
  onOff: () => void;
  onClearError?: () => void;
}) {
  if (!props.open) return null;
  void props.idleMin;
  const blocked = Boolean(props.error);
  return (
    <>
      <div
        className="sheet-backdrop open"
        onClick={() => {
          props.onClearError?.();
          props.onStay();
        }}
      />
      <aside className="sheet open confirm-sheet" role="alertdialog" aria-modal="true">
        <div className="sheet-handle" />
        <h2>{blocked ? "Авто недоступно" : "Включить Авто?"}</h2>
        {blocked ? (
          <p className="confirm-error">{props.error}</p>
        ) : (
          <>
            <div className="sheet-row">
              <span>Сессия</span>
              <span>пока не выключишь</span>
            </div>
            <div className="sheet-row">
              <span>Проверенный вывод</span>
              <span>обязателен</span>
            </div>
          </>
        )}
        <div
          className={`sheet-actions confirm-actions${blocked ? " confirm-actions-2" : ""}`}
        >
          <button
            type="button"
            className="danger"
            onClick={() => {
              props.onClearError?.();
              props.onOff();
            }}
          >
            Выкл
          </button>
          {!blocked ? (
            <button type="button" onClick={props.onStay}>
              Слушает
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                props.onClearError?.();
                props.onStay();
              }}
            >
              Понятно
            </button>
          )}
          {!blocked ? (
            <button type="button" className="primary" onClick={props.onConfirm}>
              Авто
            </button>
          ) : null}
        </div>
      </aside>
    </>
  );
}
