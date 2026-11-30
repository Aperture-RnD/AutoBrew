/** 404 page for unknown routes. */
import { Link } from "react-router";
import { PageTitle } from "../components/ui";

export function NotFoundPage() {
  return (
    <div className="card stack">
      <PageTitle title="Page not found">Page not found</PageTitle>
      <p>
        That page doesn't exist. <Link to="/">Go to the home page</Link>
      </p>
    </div>
  );
}
