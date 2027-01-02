package edge

import "github.com/linketic/linketic/internal/resources"

// mergeUTM 委托至 resources.MergeUTM，确保边缘跳转与路由预览使用完全一致的 UTM 合并语义。
func mergeUTM(target string, fields *resources.UTMFields) string {
	return resources.MergeUTM(target, fields)
}
