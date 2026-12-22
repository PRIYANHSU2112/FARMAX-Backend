-- D-81 P1: the warehouse vet kind is now FARMX (spec 21.1). A renamed enum value keeps its
-- identity, so existing rows and vets_kind_node_check ("kind" = 'FARMX') keep working unchanged.
ALTER TYPE "VetKind" RENAME VALUE 'WAREHOUSE' TO 'FARMX';
