import { useLocation } from 'react-router-dom';
import { BackLink, WorkbenchHeading } from '../../../shared/ui/Workbench';
import { Empty } from '../../../shared/ui/components';
import { renderDomainPreview } from './DomainPreview';
import { filePreview, previewLabels } from './spec';

// Modifier-click and the pane's full-page link must read the same frozen script and anchor.
export function ScriptReaderPage() {
  const location = useLocation();
  const spec = filePreview(location.pathname + location.search + location.hash, '脚本');
  if (!spec || (spec.kind !== 'experiment_script' && spec.kind !== 'experiment_verifier'))
    return <Empty title="未指定实验脚本" />;
  return (
    <article className="card min-w-0 p-5">
      <BackLink to={location.pathname.split('/').slice(0, 3).join('/') + '/experiments'}>返回独立实验</BackLink>
      <WorkbenchHeading eyebrow="独立实验" title={previewLabels[spec.kind]} />
      {renderDomainPreview(spec)}
    </article>
  );
}
