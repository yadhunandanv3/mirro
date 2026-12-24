import BoardCard from './BoardCard.jsx';

export default function BoardGrid({ boards, actions, showWorkspace = false, recent = false }) {
  return (
    <ul className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3" data-testid="board-grid">
      {boards.map((board) => (
        <li key={board.id}>
          <BoardCard board={board} showWorkspace={showWorkspace} recent={recent} onShare={actions.share} onRename={actions.rename} onDelete={actions.remove} />
        </li>
      ))}
    </ul>
  );
}
