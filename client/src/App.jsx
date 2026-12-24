import { Route, Routes } from 'react-router-dom';
import DashboardLayout from './components/DashboardLayout.jsx';
import { ProtectedRoute, PublicOnlyRoute } from './components/RouteGuards.jsx';
import { Toaster } from './components/ui/misc.jsx';
import BoardPage from './pages/BoardPage.jsx';
import { HomeRedirect, RecentBoards, SharedBoards, WorkspaceHome } from './pages/DashboardPages.jsx';
import JoinPage from './pages/JoinPage.jsx';
import LoginPage from './pages/LoginPage.jsx';
import NotFoundPage from './pages/NotFoundPage.jsx';
import RegisterPage from './pages/RegisterPage.jsx';
import StatusPage from './pages/StatusPage.jsx';

export default function App() {
  return (
    <>
      <Routes>
        <Route element={<PublicOnlyRoute />}>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
        </Route>

        <Route element={<ProtectedRoute />}>
          <Route element={<DashboardLayout />}>
            <Route index element={<HomeRedirect />} />
            <Route path="w/:workspaceId" element={<WorkspaceHome />} />
            <Route path="recent" element={<RecentBoards />} />
            <Route path="shared" element={<SharedBoards />} />
          </Route>
          <Route path="board/:boardId" element={<BoardPage />} />
          <Route path="boards/:boardId" element={<BoardPage />} />
          <Route path="join/:token" element={<JoinPage />} />
        </Route>

        {/* Phase 0 health page: development builds only. */}
        {import.meta.env.DEV && <Route path="/status" element={<StatusPage />} />}
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
      <Toaster />
    </>
  );
}
