-- Test database for podpowiadasie. Recreates its own database only.
if db_id('podpowiadasie_test') is not null
begin
    alter database podpowiadasie_test set single_user with rollback immediate;
    drop database podpowiadasie_test;
end
create database podpowiadasie_test;
GO
use podpowiadasie_test;
GO
create table [user] (id int not null primary key, name nvarchar(100) not null);
-- no foreign key: name matching
create table address (id int not null primary key, userid int not null, street nvarchar(200));
-- foreign key
create table phone (id int not null primary key, userid int not null references [user](id), number varchar(30));
-- two foreign keys to the same table
create table orders (id int not null primary key,
    created_by int not null references [user](id), updated_by int null references [user](id));
-- foreign key with two columns
create table order_line (order_id int not null references orders(id), line_no int not null, primary key (order_id, line_no));
create table shipment (id int not null primary key, order_id int not null, line_no int not null,
    foreign key (order_id, line_no) references order_line(order_id, line_no));
-- self-join
create table employee (id int not null primary key, manager_id int null references employee(id));
GO
create schema [my sales];
GO
create table [my sales].[invoice item] (id int not null primary key, [user id] int not null references dbo.[user](id));
