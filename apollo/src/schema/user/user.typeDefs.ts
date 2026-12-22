import { gql } from 'apollo-server';

export const userTypeDefs = gql`
  type User {
    id: ID!
    username: String!
    email: String
    external_id: String
  }

  type Query {
    users: [User!]!
  }

  type Mutation {
    updateUser(id: ID!, username: String, email: String): User
    deleteUser(id: ID!): User
  }
`;
