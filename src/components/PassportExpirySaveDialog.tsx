import { Modal } from "@/components/Modal";

/** Reuse the ERP dialog and buttons; an expired document has no save override. */
export function PassportExpirySaveDialog({ message, onClose }: {
  message: string | null;
  onClose: () => void;
}) {
  return <Modal open={Boolean(message)} title="تعذر حفظ التنفيذ" onClose={onClose} maxWidth={480}
    footer={<button type="button" className="btn btn-gold" onClick={onClose}>مراجعة بيانات الجواز</button>}>
    <p role="alert" style={{ margin: 0, color: "#0f1b3d", fontWeight: 700, lineHeight: 1.8 }}>{message}</p>
  </Modal>;
}
