package privacy

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type fakeRow struct{ n int }

func (f fakeRow) Scan(dest ...any) error {
	*(dest[0].(*int)) = f.n
	return nil
}

type captureQueryer struct {
	queries []string
	counts  []int
}

func (c *captureQueryer) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	c.queries = append(c.queries, sql)
	idx := len(c.queries) - 1
	n := 0
	if idx < len(c.counts) {
		n = c.counts[idx]
	}
	return fakeRow{n: n}
}

func TestCheckCloseBlockersStatusEnumsAligned(t *testing.T) {
	q := &captureQueryer{counts: []int{0, 0, 0, 1, 1, 1}}
	blockers, err := CheckCloseBlockers(context.Background(), q, uuid.New())
	if err != nil {
		t.Fatalf("CheckCloseBlockers 执行失败: %v", err)
	}
	if len(blockers) != 3 {
		t.Fatalf("期望命中 open_invoice/pending_appeal/pending_report 3 项，实际: %v", blockers)
	}
	joined := strings.Join(q.queries, "\n")
	for _, want := range []string{
		"i.status IN ('unpaid','overdue','open','disputed','past_due')",
		"state IN ('received','pending','needs_info')",
		"rp.state IN ('received','triaged','investigating','needs_info','open','in_review','pending')",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("SQL 缺少枚举对齐条件: %s", want)
		}
	}
}
