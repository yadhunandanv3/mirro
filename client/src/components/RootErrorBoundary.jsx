import { Component } from 'react';

/**
 * Last line of defence: an unexpected rendering error shows a plain page with a reload button instead of a blank screen.
 * Nothing about the error (message, stack, data) is shown to the visitor or sent anywhere; the browser console keeps the details for development.
 */
export default class RootErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error('Unhandled rendering error', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" data-testid="root-error" className="flex min-h-screen flex-col items-center justify-center gap-4 bg-slate-50 px-6 text-center">
        <h1 className="text-xl font-semibold text-slate-900">Something went wrong</h1>
        <p className="max-w-md text-sm text-slate-600">Mirro hit an unexpected problem. Your saved work is safe. Reloading the page usually fixes it.</p>
        <button type="button" onClick={() => window.location.reload()} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">
          Reload the page
        </button>
      </div>
    );
  }
}
