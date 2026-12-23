import React from 'react';

const dateFormat = new Intl.DateTimeFormat('en', {dateStyle: 'medium', timeZone: 'UTC'});

export default function LastEdited({date}: {date: string}) {
  return (
    <p className="margin-bottom--sm">
      <small>Last edited <time dateTime={date}>{dateFormat.format(new Date(date))}</time></small>
    </p>
  );
}
