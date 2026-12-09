import { data } from "react-router";
import { ZodError } from "zod";
import { UserError } from "./errors";

type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { key: string; params: Record<string, string | number> } };

// Wraps route actions: expected errors become data for the page; unexpected ones go to the error boundary.
const runAction = async <T>(fn: () => Promise<T>): Promise<ActionResult<T>> => {
  try {
    return { ok: true, data: await fn() };
  } catch (error) {
    if (error instanceof Response) throw error; // auth redirects, etc.
    if (error instanceof UserError) {
      return { ok: false, error: { key: error.key, params: error.params } };
    }
    if (error instanceof ZodError) {
      const fields = error.issues.map((issue) => issue.path.join(".")).join(", ");
      return { ok: false, error: { key: "errors.invalidInput", params: { fields } } };
    }
    throw error;
  }
};

// Wraps admin page loaders: no permission / not found becomes a 403/404 response, which app.tsx's
// error boundary shows as a message inside the app (a thrown UserError would be a raw error page).
const withUserErrors =
  <Args, T>(loader: (args: Args) => Promise<T>) =>
  async (args: Args): Promise<T> => {
    try {
      return await loader(args);
    } catch (error) {
      if (error instanceof UserError) throw data({ key: error.key }, { status: error.status });
      throw error;
    }
  };

export { runAction, withUserErrors };
export type { ActionResult };
