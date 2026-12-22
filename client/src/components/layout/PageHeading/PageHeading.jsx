import React from 'react';

/** Заголовок страницы с той же линейной иконкой, что и в главном меню. */
export function PageHeading({
  as: Tag = 'h1',
  iconClass,
  className = 'title',
  children,
  ...props
}) {
  const classes = [className, 'page-heading'].filter(Boolean).join(' ');
  return (
    <Tag className={classes} {...props}>
      {iconClass ? <i className={`page-heading-icon ${iconClass}`} aria-hidden="true" /> : null}
      <span className="page-heading__text">{children}</span>
    </Tag>
  );
}
