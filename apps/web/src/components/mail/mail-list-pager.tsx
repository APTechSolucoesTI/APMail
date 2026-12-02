import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';

/** Compact Outlook-like pager for the mail list header: range + previous/next only. */
export function MailListPager({
  page,
  pageSize,
  total,
  onPageChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
}) {
  const count = total.toLocaleString('pt-BR');
  if (pageSize === 0)
    return (
      <span
        className="shrink-0 text-xs tabular-nums text-muted-foreground"
        title="Paginação ilimitada"
      >
        {count}
      </span>
    );
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  return (
    <nav aria-label="Paginação da listagem" className="flex shrink-0 items-center gap-0.5">
      <span
        className="px-1 text-xs tabular-nums text-muted-foreground"
        title={`Página ${page} de ${pages}`}
      >
        {start}–{Math.min(page * pageSize, total)} de {count}
      </span>
      {pages > 1 && (
        <>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Página anterior"
            disabled={page <= 1}
            onClick={() => onPageChange(page - 1)}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Próxima página"
            disabled={page >= pages}
            onClick={() => onPageChange(page + 1)}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </>
      )}
    </nav>
  );
}
