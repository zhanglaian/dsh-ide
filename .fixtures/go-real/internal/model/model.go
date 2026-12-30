// Package model 是声明索引夹具：struct / interface / 泛型 / 分组声明各来一份。
package model

// Order 是普通 struct。
type Order struct {
	ID int
}

// Repo 是普通 interface。
type Repo interface {
	Find(id int) error
}

// Set 是带类型参数的泛型 struct（Go 1.18+）。
type Set[T comparable] struct {
	items map[T]struct{}
}

// Handler 是函数类型：也是用户会从类列表里跳过去的类型名。
type Handler func(order Order) error

// Store 用分组声明写一组类型（gofmt 下最常见的形态）。
type (
	// Line 是分组里的 struct。
	Line struct {
		Price int
	}
	// Saver 是分组里的 interface。
	Saver interface {
		Save(line Line) error
	}
	// Pair 是分组里的泛型别名。
	Pair[K comparable, V any] = map[K]V
	// Middleware 是分组里的函数类型。
	Middleware func(next Handler) Handler
)
