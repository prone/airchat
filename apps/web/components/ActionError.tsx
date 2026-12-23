/** The result of an action that failed. Nothing is shown when `message` is null. */
export default function ActionError({ message }: { message: string | null }) {
  if (!message) return null;
  return <p className="notice notice-danger mb-3" role="alert">{message}</p>;
}
