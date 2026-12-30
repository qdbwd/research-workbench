import { NavLink } from 'react-router-dom';

export function KnowledgeTabs() {
  const style =
    'max-md:inline-flex max-md:min-h-9 max-md:items-center max-md:rounded-full max-md:border max-md:border-line max-md:bg-white max-md:[&.active]:border-[#cde0d8] max-md:[&.active]:bg-[#eef5f2] border-b-2 border-transparent px-3 py-2 text-sm text-control hover:no-underline [&.active]:border-brand [&.active]:font-semibold [&.active]:text-brand';
  return (
    <nav aria-label="知识库内容" className="mb-5 flex flex-wrap gap-1 max-md:gap-1.5 border-b border-line max-md:border-0">
      <NavLink to="/knowledge" end className={style}>
        已发布文章
      </NavLink>
      <NavLink to="/knowledge/reviews" className={style}>
        草稿与审阅
      </NavLink>
    </nav>
  );
}
